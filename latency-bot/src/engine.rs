use crate::clob::{run_book_task, BookTaskCfg};
use crate::config::Config;
use crate::exec_live::LiveExec;
use crate::gamma;
use crate::paper::{PaperExec, PaperOrder};
use crate::pnl::{Ledger, Portfolio};
use crate::types::{taker_fee_usdc, BookTop, EngineEvent, MarketInfo, Outcome, Side, Spot};
use crate::util::{norm_cdf, now_ms, round_to_tick};
use anyhow::Result;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::time::Duration;
use tokio::sync::{mpsc, watch};
use tokio::time::MissedTickBehavior;

// ---------------------------------------------------------------------------
// Fair value under the actual resolution rule:
// "Up" iff TWAP(window) >= price at window start.
// TWAP_total = (W*A + tau*S)/(W+tau) with A = realized running average over the
// elapsed W seconds; the average of the remaining driftless path has mean S and
// std sigma$*sqrt(tau/3), so:
//   p_up = Phi( ((W*A + tau*S)/(W+tau) - K) / ((tau/(W+tau)) * sigma$ * sqrt(tau/3)) )
// ---------------------------------------------------------------------------

pub struct FairInputs {
    pub spot: f64,
    pub strike: f64,
    pub twap_avg: f64,
    pub twap_wsum_s: f64,
    pub ttl_s: f64,
    pub sigma_1s: f64,
    pub vol_mult: f64,
}

pub fn fair_up(i: &FairInputs) -> f64 {
    let ttl = i.ttl_s.max(0.0);
    let wsum = i.twap_wsum_s.max(0.0);
    let denom = wsum + ttl;
    if denom <= 1e-9 || i.spot <= 0.0 {
        return if i.spot >= i.strike { 0.995 } else { 0.005 };
    }
    let a = if wsum > 0.0 { i.twap_avg } else { i.spot };
    let mean = (wsum * a + ttl * i.spot) / denom;
    let sigma_dollar = i.spot * i.sigma_1s.max(1e-6) * i.vol_mult.max(0.1);
    let std = (ttl / denom) * sigma_dollar * (ttl / 3.0).sqrt();
    if std <= 1e-9 {
        return if mean >= i.strike { 0.995 } else { 0.005 };
    }
    norm_cdf((mean - i.strike) / std).clamp(0.005, 0.995)
}

/// Highest price p we can pay such that p + fee(p) <= fair - min_edge,
/// with fee(p) = rate * min(p, 1-p).
pub fn max_buy_price_for_edge(fair: f64, min_edge: f64, rate: f64) -> f64 {
    let f = fair - min_edge;
    if f <= 0.0 {
        return 0.0;
    }
    if rate <= 0.0 {
        return f.min(0.999);
    }
    let low = f / (1.0 + rate);
    if low <= 0.5 {
        return low.max(0.0);
    }
    ((f - rate) / (1.0 - rate)).clamp(0.5, 0.999)
}

pub fn sell_net_per_share(price: f64, fee_bps: u32) -> f64 {
    price - (fee_bps as f64 / 10_000.0) * price.min(1.0 - price)
}

/// Book-anchored target: the stale book's own mid plus the model-implied move
/// since the jump. Absolute model-vs-market disagreement cancels; only the
/// *change* the book hasn't priced yet remains.
pub fn anchored_target(book_mid: f64, delta_fair_o: f64) -> f64 {
    (book_mid + delta_fair_o).clamp(0.01, 0.99)
}

// ---------------------------------------------------------------------------
// Engine
// ---------------------------------------------------------------------------

pub enum ExecBackend {
    Paper(PaperExec),
    Live(LiveExec),
}

struct ActiveMarket {
    info: MarketInfo,
    strike: Option<f64>,
    strike_src: &'static str,
    twap_num: f64,
    twap_wsum: f64,
    last_integrate_ms: Option<u64>,
    books: HashMap<String, BookTop>,
    book_task: tokio::task::JoinHandle<()>,
    entries: u32,
    tradable: bool,
}

impl ActiveMarket {
    fn twap_avg(&self) -> f64 {
        if self.twap_wsum > 0.0 {
            self.twap_num / self.twap_wsum
        } else {
            0.0
        }
    }
}

impl Drop for ActiveMarket {
    fn drop(&mut self) {
        self.book_task.abort();
    }
}

enum Action {
    Enter {
        outcome: Outcome,
        token: String,
        limit: f64,
        size: f64,
        meta: Value,
    },
    Exit {
        outcome: Outcome,
        token: String,
        limit: f64,
        size: f64,
        avg_cost: f64,
        reason: &'static str,
        meta: Value,
    },
}

pub struct Engine {
    cfg: Config,
    http: reqwest::Client,
    exec: ExecBackend,
    portfolio: Portfolio,
    ledger: Ledger,
    ev_tx: mpsc::Sender<EngineEvent>,
    spot: Spot,
    cur: Option<ActiveMarket>,
    /// Recent (ts_ms, fair_up) samples for book-anchored delta computation.
    fair_hist: std::collections::VecDeque<(u64, f64)>,
    next_signal_id: u64,
    last_eval_ms: u64,
    last_entry_ms: u64,
    armed_until_ms: u64,
    pause_until_ms: u64,
    kill: bool,
}

impl Engine {
    pub fn new(
        cfg: Config,
        http: reqwest::Client,
        exec: ExecBackend,
        ledger: Ledger,
        ev_tx: mpsc::Sender<EngineEvent>,
    ) -> Engine {
        let bankroll = cfg.paper.bankroll;
        Engine {
            cfg,
            http,
            exec,
            portfolio: Portfolio::new(bankroll),
            ledger,
            ev_tx,
            spot: Spot::default(),
            cur: None,
            fair_hist: std::collections::VecDeque::with_capacity(1024),
            next_signal_id: 1,
            last_eval_ms: 0,
            last_entry_ms: 0,
            armed_until_ms: 0,
            pause_until_ms: 0,
            kill: false,
        }
    }

    pub async fn run(
        mut self,
        mut spot_rx: watch::Receiver<Spot>,
        mut ev_rx: mpsc::Receiver<EngineEvent>,
        mut shutdown: watch::Receiver<bool>,
    ) -> Result<()> {
        self.ledger.write(json!({
            "ev": "start",
            "mode": if matches!(self.exec, ExecBackend::Live(_)) { "live" } else { "paper" },
            "cfg": {
                "min_edge": self.cfg.signal.min_edge,
                "trade_usdc": self.cfg.risk.trade_usdc,
                "sim_latency_ms": self.cfg.paper.sim_latency_ms,
                "require_jump": self.cfg.signal.require_jump,
                "jump_bps": self.cfg.signal.jump_bps,
            }
        }));
        self.ensure_market().await;

        let mut hot = tokio::time::interval(Duration::from_millis(25));
        hot.set_missed_tick_behavior(MissedTickBehavior::Skip);
        let mut discovery =
            tokio::time::interval(Duration::from_secs(self.cfg.market.discovery_interval_s.max(5)));
        discovery.set_missed_tick_behavior(MissedTickBehavior::Skip);
        let mut mark =
            tokio::time::interval(Duration::from_secs(self.cfg.data.mark_interval_s.max(10)));
        mark.set_missed_tick_behavior(MissedTickBehavior::Skip);

        loop {
            tokio::select! {
                _ = shutdown.changed() => {
                    tracing::info!("shutdown requested");
                    break;
                }
                _ = hot.tick() => {
                    self.on_hot_tick().await;
                }
                changed = spot_rx.changed() => {
                    if changed.is_err() { break; }
                    let s = spot_rx.borrow_and_update().clone();
                    self.on_spot(s).await;
                }
                Some(ev) = ev_rx.recv() => {
                    self.on_event(ev).await;
                }
                _ = discovery.tick() => {
                    self.ensure_market().await;
                }
                _ = mark.tick() => {
                    self.write_mark();
                }
            }
        }
        self.finalize().await;
        Ok(())
    }

    async fn finalize(&mut self) {
        if let ExecBackend::Live(live) = &self.exec {
            live.cancel_all().await;
        }
        self.write_mark();
        self.ledger.write(json!({"ev": "stop"}));
        match crate::pnl::report(&self.ledger.path) {
            Ok(r) => println!("\n{r}"),
            Err(e) => tracing::warn!("report failed: {e}"),
        }
    }

    // -- data handlers -----------------------------------------------------

    async fn on_spot(&mut self, s: Spot) {
        let now = now_ms();
        // Latency-arm on a fast spot move.
        if s.jump_ret.abs() >= self.cfg.signal.jump_bps * 1e-4 {
            self.armed_until_ms = now + self.cfg.signal.jump_arm_ms;
        }
        // Strike capture at (or after) window start + TWAP integration.
        if let Some(cur) = &mut self.cur {
            let start = cur.info.window_start_ms;
            let end = cur.info.end_ms;
            if s.ts_ms >= start {
                if cur.strike.is_none() {
                    cur.strike = Some(s.mid);
                    cur.strike_src = "live-capture";
                    tracing::info!(
                        "[{}] strike captured live: {:.2} ({}ms after window start)",
                        cur.info.slug, s.mid, s.ts_ms.saturating_sub(start)
                    );
                }
                let t1 = s.ts_ms.min(end);
                let t0 = cur.last_integrate_ms.unwrap_or(t1).min(end).max(start);
                let dt = (t1.saturating_sub(t0)) as f64 / 1000.0;
                if dt > 0.0 && dt < 30.0 {
                    cur.twap_num += s.mid * dt;
                    cur.twap_wsum += dt;
                }
                cur.last_integrate_ms = Some(t1);
            }
        }
        self.spot = s;
        let now2 = now_ms();
        if let Some((fair, _)) = self.current_fair_up(now2) {
            self.fair_hist.push_back((now2, fair));
            let horizon = now2.saturating_sub(self.cfg.signal.jump_window_ms.max(500) * 4);
            while self.fair_hist.front().map(|(t, _)| *t < horizon).unwrap_or(false) {
                self.fair_hist.pop_front();
            }
        }
        self.eval_and_act(false).await;
    }

    /// fair_up as of ~`age_ms` ago, if our history reaches back far enough.
    fn fair_up_before(&self, now: u64, age_ms: u64) -> Option<f64> {
        let target = now.saturating_sub(age_ms);
        let oldest = self.fair_hist.front()?.0;
        // Require at least half the window of history so the delta is meaningful.
        if oldest > now.saturating_sub(age_ms / 2) {
            return None;
        }
        let mut best: Option<f64> = None;
        for (t, f) in self.fair_hist.iter() {
            if *t <= target {
                best = Some(*f);
            } else {
                break;
            }
        }
        best.or(Some(self.fair_hist.front()?.1))
    }

    async fn on_event(&mut self, ev: EngineEvent) {
        match ev {
            EngineEvent::Book { condition_id, token, top } => {
                let mut relevant = false;
                if let Some(cur) = &mut self.cur {
                    if cur.info.condition_id == condition_id {
                        cur.books.insert(token, top);
                        relevant = true;
                    }
                }
                if relevant {
                    self.eval_and_act(false).await;
                }
            }
            EngineEvent::LastTrade { condition_id, token, price } => {
                if let Some(cur) = &self.cur {
                    if cur.info.condition_id == condition_id {
                        tracing::debug!("last trade {token}: {price}");
                    }
                }
            }
            EngineEvent::WsAlive { .. } => {}
        }
    }

    async fn on_hot_tick(&mut self) {
        self.portfolio.roll_day_if_needed();
        self.poll_paper_fills();
        self.maybe_rollover().await;
        self.eval_and_act(true).await;
    }

    fn poll_paper_fills(&mut self) {
        let books = self.cur.as_ref().map(|c| c.books.clone()).unwrap_or_default();
        let fills = match &mut self.exec {
            ExecBackend::Paper(p) => p.poll(&books),
            ExecBackend::Live(_) => Vec::new(),
        };
        for (order, res) in fills {
            let mut pnl: Option<f64> = None;
            if res.filled > 0.0 {
                match order.side {
                    Side::Buy => self.portfolio.on_buy_fill(
                        &order.token,
                        order.outcome,
                        res.filled,
                        res.avg_price,
                        res.fee_usdc,
                    ),
                    Side::Sell => {
                        pnl = Some(self.portfolio.on_sell_fill(
                            &order.token,
                            res.filled,
                            res.avg_price,
                            res.fee_usdc,
                        ));
                    }
                }
            }
            tracing::info!(
                "paper {} {} {}: {:.2}/{:.2} sh @ {:.3} fee {:.3} ({}, {}ms){}",
                order.side.as_str(),
                order.outcome.as_str(),
                &order.token[..8.min(order.token.len())],
                res.filled,
                order.size,
                res.avg_price,
                res.fee_usdc,
                res.status,
                res.latency_ms,
                pnl.map(|p| format!(" pnl {p:+.3}")).unwrap_or_default()
            );
            self.ledger.write(json!({
                "ev": "fill",
                "backend": "paper",
                "signal_id": order.signal_id,
                "market": order.condition_id,
                "token": order.token,
                "outcome": order.outcome.as_str(),
                "side": order.side.as_str(),
                "req_size": order.size,
                "limit": order.limit,
                "shares": res.filled,
                "price": res.avg_price,
                "fee": res.fee_usdc,
                "status": res.status,
                "latency_ms": res.latency_ms,
                "book_age_ms": order.book_age_ms,
                "pnl": pnl,
            }));
            self.after_realized_change();
        }
    }

    async fn maybe_rollover(&mut self) {
        let ended = self
            .cur
            .as_ref()
            .map(|c| now_ms() > c.info.end_ms + 1_000)
            .unwrap_or(false);
        if !ended {
            return;
        }
        let cur = self.cur.take().unwrap();
        let twap = if cur.twap_wsum > 0.0 { cur.twap_avg() } else { self.spot.mid };
        match cur.strike {
            Some(strike) => {
                let up_wins = twap >= strike;
                let winner = if up_wins { "UP" } else { "DOWN" };
                tracing::info!(
                    "[{}] window ended: twap {:.2} vs strike {:.2} -> {} (proxy resolution)",
                    cur.info.slug, twap, strike, winner
                );
                let rows = self.portfolio.resolve_market(
                    &cur.info.up_token,
                    &cur.info.down_token,
                    up_wins,
                );
                self.ledger.write(json!({
                    "ev": "window_end",
                    "market": cur.info.condition_id,
                    "slug": cur.info.slug,
                    "twap": twap,
                    "strike": strike,
                    "strike_src": cur.strike_src,
                    "winner": winner,
                    "twap_coverage_s": cur.twap_wsum,
                }));
                for (token, shares, pnl) in rows {
                    let outcome = cur.info.outcome_of(&token).map(|o| o.as_str()).unwrap_or("?");
                    tracing::info!(
                        "[{}] resolution: {} {:.2} sh -> pnl {:+.3} USDC",
                        cur.info.slug, outcome, shares, pnl
                    );
                    self.ledger.write(json!({
                        "ev": "resolve",
                        "market": cur.info.condition_id,
                        "token": token,
                        "outcome": outcome,
                        "winner": winner,
                        "shares": shares,
                        "pnl": pnl,
                    }));
                }
                self.after_realized_change();
            }
            None => {
                self.ledger.write(json!({
                    "ev": "window_end",
                    "market": cur.info.condition_id,
                    "slug": cur.info.slug,
                    "twap": twap,
                    "strike": null,
                    "note": "no strike; window observed only",
                }));
            }
        }
        drop(cur); // aborts the book task
        self.ensure_market().await;
    }

    fn after_realized_change(&mut self) {
        if self.portfolio.day_realized <= -self.cfg.risk.daily_loss_limit && !self.kill {
            self.kill = true;
            tracing::error!(
                "DAILY LOSS LIMIT hit ({:+.2} USDC) — entries disabled (exits still manage)",
                self.portfolio.day_realized
            );
            self.ledger.write(json!({"ev":"kill","reason":"daily_loss_limit","day_realized":self.portfolio.day_realized}));
        }
        if self.portfolio.consecutive_losses >= self.cfg.risk.max_consecutive_losses {
            let until = now_ms() + self.cfg.risk.loss_pause_s * 1000;
            if until > self.pause_until_ms {
                self.pause_until_ms = until;
                tracing::warn!(
                    "{} consecutive losses — pausing entries for {}s",
                    self.portfolio.consecutive_losses,
                    self.cfg.risk.loss_pause_s
                );
                self.ledger.write(json!({"ev":"pause","reason":"consecutive_losses","seconds":self.cfg.risk.loss_pause_s}));
            }
        }
    }

    // -- market discovery --------------------------------------------------

    async fn ensure_market(&mut self) {
        if let Some(cur) = &self.cur {
            if now_ms() <= cur.info.end_ms {
                return;
            }
        }
        let info = match gamma::find_active(&self.http, &self.cfg).await {
            Ok(Some(i)) => i,
            Ok(None) => {
                tracing::debug!("no active market found");
                return;
            }
            Err(e) => {
                tracing::warn!("discovery failed: {e}");
                return;
            }
        };
        if self.cur.as_ref().map(|c| c.info.condition_id == info.condition_id).unwrap_or(false) {
            return;
        }

        let task_cfg = BookTaskCfg {
            ws_url: self.cfg.endpoints.clob_ws.clone(),
            rest_base: self.cfg.endpoints.clob.clone(),
            condition_id: info.condition_id.clone(),
            tokens: vec![info.up_token.clone(), info.down_token.clone()],
            tick: info.tick,
        };
        let book_task = tokio::spawn(run_book_task(task_cfg, self.ev_tx.clone()));

        let now = now_ms();
        let mut strike = None;
        let mut strike_src = "pending-window-start";
        let mut twap_num = 0.0;
        let mut twap_wsum = 0.0;
        let mut tradable = true;
        let elapsed_ms = now.saturating_sub(info.window_start_ms);

        if elapsed_ms > 3_000 {
            // Joined mid-window: seed strike + partial TWAP from public candles.
            match gamma::seed_window(
                &self.http,
                &self.cfg.endpoints.binance_vision_rest,
                info.window_start_ms,
            )
            .await
            {
                Ok(seed) => {
                    strike = Some(seed.strike);
                    strike_src = "klines-seed";
                    if let Some((avg, wsum)) = seed.partial_twap {
                        twap_num = avg * wsum;
                        twap_wsum = wsum;
                    }
                    tracing::info!(
                        "[{}] seeded from klines: strike {:.2}, partial twap over {:.0}s",
                        info.slug, seed.strike, twap_wsum
                    );
                }
                Err(e) => {
                    let frac = elapsed_ms as f64 / (info.window_s() * 1000.0);
                    if frac <= self.cfg.market.max_unseeded_join_frac && self.spot.mid > 0.0 {
                        strike = Some(self.spot.mid);
                        strike_src = "approx-join";
                        tracing::warn!(
                            "[{}] kline seed failed ({e}); approximating strike with current spot"
                        , info.slug);
                    } else {
                        tradable = false;
                        tracing::warn!(
                            "[{}] kline seed failed ({e}) and {:.0}% of window elapsed — observing only",
                            info.slug, frac * 100.0
                        );
                    }
                }
            }
        }

        tracing::info!(
            "market: {} | \"{}\" | ends in {:.0}s | tick {} | min {} sh | taker fee {} bps | neg_risk {}",
            info.slug,
            info.question,
            info.ttl_s(now),
            info.tick,
            info.min_order_size,
            info.taker_fee_bps,
            info.neg_risk
        );
        self.ledger.write(json!({
            "ev": "market",
            "slug": info.slug,
            "question": info.question,
            "market": info.condition_id,
            "up_token": info.up_token,
            "down_token": info.down_token,
            "window_start_ms": info.window_start_ms,
            "end_ms": info.end_ms,
            "taker_fee_bps": info.taker_fee_bps,
            "tick": info.tick,
            "strike": strike,
            "strike_src": strike_src,
            "tradable": tradable,
        }));

        self.cur = Some(ActiveMarket {
            info,
            strike,
            strike_src,
            twap_num,
            twap_wsum,
            last_integrate_ms: None,
            books: HashMap::new(),
            book_task,
            entries: 0,
            tradable,
        });
        // Fair values are strike-relative: never let anchored deltas span two
        // different windows.
        self.fair_hist.clear();
    }

    // -- signal evaluation -------------------------------------------------

    async fn eval_and_act(&mut self, from_timer: bool) {
        let now = now_ms();
        if now.saturating_sub(self.last_eval_ms) < self.cfg.signal.eval_throttle_ms && !from_timer {
            return;
        }
        self.last_eval_ms = now;
        if let Some(action) = self.plan(now) {
            self.act(action).await;
        }
    }

    fn current_fair_up(&self, now: u64) -> Option<(f64, &ActiveMarket)> {
        let cur = self.cur.as_ref()?;
        let strike = cur.strike?;
        if self.spot.mid <= 0.0 || now.saturating_sub(self.spot.ts_ms) > 3_000 {
            return None;
        }
        let fair = fair_up(&FairInputs {
            spot: self.spot.mid,
            strike,
            twap_avg: cur.twap_avg(),
            twap_wsum_s: cur.twap_wsum,
            ttl_s: cur.info.ttl_s(now),
            sigma_1s: self.spot.sigma_1s,
            vol_mult: self.cfg.signal.vol_mult,
        });
        Some((fair, cur))
    }

    fn plan(&self, now: u64) -> Option<Action> {
        let (fair, cur) = self.current_fair_up(now)?;
        let ttl = cur.info.ttl_s(now);

        // ---- exits first (always allowed, even under kill/pause) ----
        for (token, pos) in &self.portfolio.positions {
            let Some(outcome) = cur.info.outcome_of(token) else { continue };
            if let ExecBackend::Paper(p) = &self.exec {
                if p.pending_for(token) {
                    continue;
                }
            }
            let Some(book) = cur.books.get(token) else { continue };
            let Some(bid) = book.best_bid() else { continue };
            let fair_o = if outcome == Outcome::Up { fair } else { 1.0 - fair };
            let limit = round_to_tick(bid.price - 3.0 * book.tick, book.tick);
            let (avg, fillable) = book.walk_sell(pos.shares, limit);
            if fillable <= 0.0 {
                continue;
            }
            let net = sell_net_per_share(avg, cur.info.taker_fee_bps);
            let avg_cost = pos.avg_cost();
            let s = &self.cfg.signal;
            // stop_fair trusts the absolute model level; in book-anchored mode
            // entries deliberately don't, so only the price stop applies there.
            let stop_fair_active = !s.anchor.eq_ignore_ascii_case("book");
            let reason = if net >= avg_cost + s.take_profit {
                Some("take_profit")
            } else if net <= avg_cost - s.stop_loss_price {
                Some("stop_price")
            } else if stop_fair_active && fair_o <= avg_cost - s.stop_loss_fair {
                Some("stop_fair")
            } else if ttl < s.flatten_ttl_s && fair_o < s.hold_min_fair {
                Some("flatten_pre_resolution")
            } else {
                None
            };
            if let Some(reason) = reason {
                return Some(Action::Exit {
                    outcome,
                    token: token.clone(),
                    limit,
                    size: fillable,
                    avg_cost,
                    reason,
                    meta: json!({
                        "fair_o": fair_o,
                        "bid": bid.price,
                        "exp_avg": avg,
                        "exp_net": net,
                        "ttl_s": ttl,
                    }),
                });
            }
        }

        // ---- entries ----
        if self.kill || now < self.pause_until_ms || !cur.tradable || !cur.info.accepting {
            return None;
        }
        let s = &self.cfg.signal;
        let elapsed_s = (now.saturating_sub(cur.info.window_start_ms)) as f64 / 1000.0;
        if elapsed_s < s.min_elapsed_s || ttl < s.min_ttl_s {
            return None;
        }
        if s.require_jump && now >= self.armed_until_ms {
            return None;
        }
        if cur.entries >= self.cfg.risk.max_trades_per_window {
            return None;
        }
        if now.saturating_sub(self.last_entry_ms) < self.cfg.risk.entry_cooldown_ms {
            return None;
        }
        // Single position per market at a time; no stacking while orders rest.
        let holding_this_market = self
            .portfolio
            .positions
            .keys()
            .any(|t| cur.info.outcome_of(t).is_some());
        if holding_this_market {
            return None;
        }
        if let ExecBackend::Paper(p) = &self.exec {
            if p.pending_for(&cur.info.up_token) || p.pending_for(&cur.info.down_token) {
                return None;
            }
        }
        let pending_cost = match &self.exec {
            ExecBackend::Paper(p) => p.pending_cost(),
            ExecBackend::Live(_) => 0.0,
        };
        let budget = (self.cfg.risk.max_open_usdc - self.portfolio.open_cost() - pending_cost)
            .min(self.cfg.risk.trade_usdc);
        if budget < 1.0 {
            return None;
        }

        let rate = cur.info.taker_fee_bps as f64 / 10_000.0;
        let use_book_anchor = s.anchor.eq_ignore_ascii_case("book");
        let delta_fair = if use_book_anchor {
            match self.fair_up_before(now, s.jump_window_ms) {
                Some(prev) => Some(fair - prev),
                None => return None, // not enough fair-value history yet
            }
        } else {
            None
        };
        for outcome in [Outcome::Up, Outcome::Down] {
            let fair_o = if outcome == Outcome::Up { fair } else { 1.0 - fair };
            let token = cur.info.token_for(outcome);
            let Some(book) = cur.books.get(token) else { continue };
            let (Some(bid), Some(ask)) = (book.best_bid(), book.best_ask()) else { continue };
            if ask.price - bid.price > s.max_spread {
                continue;
            }
            // What the book "should" quote right now for this outcome.
            let target_o = match delta_fair {
                Some(d) => {
                    let d_o = if outcome == Outcome::Up { d } else { -d };
                    if d_o.abs() > s.max_edge {
                        tracing::warn!(
                            "suspiciously large fair-value move {:+.3} on {} — skipping (signal.max_edge)",
                            d_o, outcome.as_str()
                        );
                        continue;
                    }
                    anchored_target(0.5 * (bid.price + ask.price), d_o)
                }
                None => fair_o,
            };
            let limit = round_to_tick(
                max_buy_price_for_edge(target_o, s.min_edge, rate),
                book.tick,
            );
            if limit < ask.price {
                continue; // no net edge at the top of book
            }
            let target = ((budget / ask.price) * 100.0).floor() / 100.0;
            let (avg, fillable) = book.walk_buy(target, limit);
            if fillable < cur.info.min_order_size.max(1.0) {
                continue;
            }
            let fee_ps = taker_fee_usdc(cur.info.taker_fee_bps, avg, 1.0);
            let edge = target_o - avg - fee_ps;
            if edge < s.min_edge {
                continue;
            }
            // Book-anchored entries still refuse trades the absolute model
            // calls a clear overpay — inheriting a mispriced book level is not
            // latency capture.
            if delta_fair.is_some() && fair_o - (avg + fee_ps) < -s.fair_veto {
                tracing::debug!(
                    "fair veto on {}: model {:.3} vs cost {:.3}",
                    outcome.as_str(), fair_o, avg + fee_ps
                );
                continue;
            }
            if edge > s.max_edge {
                tracing::warn!(
                    "suspiciously large edge {:.3} on {} (target {:.3} vs {:.3}) — skipping (signal.max_edge)",
                    edge, outcome.as_str(), target_o, avg
                );
                continue;
            }
            let book_age = now.saturating_sub(book.recv_ms.max(1));
            return Some(Action::Enter {
                outcome,
                token: token.to_string(),
                limit,
                size: fillable,
                meta: json!({
                    "fair_up": fair,
                    "fair_o": fair_o,
                    "anchor": s.anchor,
                    "target_o": target_o,
                    "delta_fair": delta_fair,
                    "spot": self.spot.mid,
                    "spot_src": self.spot.source.as_str(),
                    "strike": cur.strike,
                    "twap": cur.twap_avg(),
                    "twap_coverage_s": cur.twap_wsum,
                    "sigma_1s": self.spot.sigma_1s,
                    "jump_ret": self.spot.jump_ret,
                    "best_ask": ask.price,
                    "ask_size": ask.size,
                    "exp_avg": avg,
                    "edge": edge,
                    "ttl_s": ttl,
                    "book_age_ms": book_age,
                    "book_exch_ts_ms": book.exch_ts_ms,
                }),
            });
        }
        None
    }

    async fn act(&mut self, action: Action) {
        let now = now_ms();
        match action {
            Action::Enter { outcome, token, limit, size, meta } => {
                let signal_id = self.next_signal_id;
                self.next_signal_id += 1;
                let (condition_id, fee_bps, market_info) = match &self.cur {
                    Some(c) => (c.info.condition_id.clone(), c.info.taker_fee_bps, c.info.clone()),
                    None => return,
                };
                let book_age = meta["book_age_ms"].as_u64().unwrap_or(0);
                tracing::info!(
                    "SIGNAL #{signal_id} BUY {} {:.2} sh <= {:.3} | fair {:.3} edge {:.3} | jump {:+.1} bps | book age {} ms | ttl {:.0}s",
                    outcome.as_str(),
                    size,
                    limit,
                    meta["fair_o"].as_f64().unwrap_or(0.0),
                    meta["edge"].as_f64().unwrap_or(0.0),
                    meta["jump_ret"].as_f64().unwrap_or(0.0) * 1e4,
                    book_age,
                    meta["ttl_s"].as_f64().unwrap_or(0.0),
                );
                let mut sig_ev = json!({
                    "ev": "signal",
                    "signal_id": signal_id,
                    "market": condition_id,
                    "token": token,
                    "outcome": outcome.as_str(),
                    "side": "BUY",
                    "limit": limit,
                    "size": size,
                    "edge": meta["edge"],
                    "book_age_ms": meta["book_age_ms"],
                });
                if let (Some(dst), Some(src)) = (sig_ev.as_object_mut(), meta.as_object()) {
                    for (k, v) in src {
                        dst.entry(k.clone()).or_insert(v.clone());
                    }
                }
                self.ledger.write(sig_ev);

                self.last_entry_ms = now;
                if let Some(c) = &mut self.cur {
                    c.entries += 1;
                }
                match &mut self.exec {
                    ExecBackend::Paper(p) => {
                        p.submit(PaperOrder {
                            signal_id,
                            condition_id,
                            token,
                            outcome,
                            side: Side::Buy,
                            limit,
                            size,
                            fee_bps,
                            submitted_ms: now,
                            due_ms: 0,
                            book_age_ms: book_age,
                        });
                    }
                    ExecBackend::Live(live) => {
                        match live.execute(&market_info, Side::Buy, &token, limit, size).await {
                            Ok(res) => {
                                if res.filled > 0.0 {
                                    self.portfolio.on_buy_fill(
                                        &token,
                                        outcome,
                                        res.filled,
                                        res.avg_price,
                                        res.fee_usdc,
                                    );
                                }
                                tracing::info!(
                                    "live BUY {}: {:.2}/{:.2} @ {:.3} fee {:.3} ({}, {} ms)",
                                    outcome.as_str(), res.filled, size, res.avg_price,
                                    res.fee_usdc, res.status, res.latency_ms
                                );
                                self.ledger.write(json!({
                                    "ev": "fill", "backend": "live", "signal_id": signal_id,
                                    "market": market_info.condition_id, "token": token,
                                    "outcome": outcome.as_str(), "side": "BUY",
                                    "req_size": size, "limit": limit,
                                    "shares": res.filled, "price": res.avg_price,
                                    "fee": res.fee_usdc, "status": res.status,
                                    "latency_ms": res.latency_ms, "order_id": res.order_id,
                                    "book_age_ms": book_age, "pnl": null,
                                }));
                            }
                            Err(e) => {
                                tracing::error!("live buy failed: {e}");
                                self.ledger.write(json!({
                                    "ev": "error", "what": "live_buy", "signal_id": signal_id,
                                    "err": e.to_string(),
                                }));
                            }
                        }
                    }
                }
            }
            Action::Exit { outcome, token, limit, size, avg_cost, reason, meta } => {
                let (condition_id, fee_bps, market_info) = match &self.cur {
                    Some(c) => (c.info.condition_id.clone(), c.info.taker_fee_bps, c.info.clone()),
                    None => return,
                };
                tracing::info!(
                    "EXIT {} ({reason}): {:.2} sh >= {:.3} (cost basis {:.3})",
                    outcome.as_str(), size, limit, avg_cost
                );
                self.ledger.write(json!({
                    "ev": "exit_signal",
                    "market": condition_id,
                    "token": token,
                    "outcome": outcome.as_str(),
                    "reason": reason,
                    "limit": limit,
                    "size": size,
                    "avg_cost": avg_cost,
                    "meta": meta,
                }));
                match &mut self.exec {
                    ExecBackend::Paper(p) => {
                        p.submit(PaperOrder {
                            signal_id: 0,
                            condition_id,
                            token,
                            outcome,
                            side: Side::Sell,
                            limit,
                            size,
                            fee_bps,
                            submitted_ms: now,
                            due_ms: 0,
                            book_age_ms: 0,
                        });
                    }
                    ExecBackend::Live(live) => {
                        match live.execute(&market_info, Side::Sell, &token, limit, size).await {
                            Ok(res) => {
                                let mut pnl = None;
                                if res.filled > 0.0 {
                                    pnl = Some(self.portfolio.on_sell_fill(
                                        &token,
                                        res.filled,
                                        res.avg_price,
                                        res.fee_usdc,
                                    ));
                                }
                                tracing::info!(
                                    "live SELL {}: {:.2}/{:.2} @ {:.3} ({}, {} ms){}",
                                    outcome.as_str(), res.filled, size, res.avg_price,
                                    res.status, res.latency_ms,
                                    pnl.map(|p| format!(" pnl {p:+.3}")).unwrap_or_default()
                                );
                                self.ledger.write(json!({
                                    "ev": "fill", "backend": "live", "signal_id": null,
                                    "market": market_info.condition_id, "token": token,
                                    "outcome": outcome.as_str(), "side": "SELL",
                                    "req_size": size, "limit": limit,
                                    "shares": res.filled, "price": res.avg_price,
                                    "fee": res.fee_usdc, "status": res.status,
                                    "latency_ms": res.latency_ms, "order_id": res.order_id,
                                    "reason": reason, "pnl": pnl,
                                }));
                                self.after_realized_change();
                            }
                            Err(e) => {
                                tracing::error!("live sell failed: {e}");
                                self.ledger.write(json!({
                                    "ev": "error", "what": "live_sell", "err": e.to_string(),
                                }));
                            }
                        }
                    }
                }
            }
        }
    }

    fn write_mark(&mut self) {
        let now = now_ms();
        let (fair, slug, ttl, strike, twap, books_summary, open_value) = match &self.cur {
            Some(cur) => {
                let fair = self.current_fair_up(now).map(|(f, _)| f);
                let up = cur.books.get(&cur.info.up_token);
                let down = cur.books.get(&cur.info.down_token);
                let fmt = |b: Option<&BookTop>| {
                    b.map(|b| {
                        json!({
                            "bid": b.best_bid().map(|l| l.price),
                            "ask": b.best_ask().map(|l| l.price),
                            "age_ms": now.saturating_sub(b.recv_ms),
                        })
                    })
                    .unwrap_or(Value::Null)
                };
                (
                    fair,
                    cur.info.slug.clone(),
                    cur.info.ttl_s(now),
                    cur.strike,
                    if cur.twap_wsum > 0.0 { Some(cur.twap_avg()) } else { None },
                    json!({"up": fmt(up), "down": fmt(down)}),
                    self.portfolio.open_value(&cur.books),
                )
            }
            None => (None, String::new(), 0.0, None, None, Value::Null, 0.0),
        };
        let equity = self.portfolio.cash + open_value;
        tracing::info!(
            "MARK {} | spot {:.2} ({}) | fair_up {} | ttl {:.0}s | cash {:.2} + open {:.2} = {:.2} | realized {:+.3} | fees {:.3} | trades {} (W{} L{})",
            if slug.is_empty() { "-" } else { &slug },
            self.spot.mid,
            self.spot.source.as_str(),
            fair.map(|f| format!("{f:.3}")).unwrap_or_else(|| "-".into()),
            ttl,
            self.portfolio.cash,
            open_value,
            equity,
            self.portfolio.realized,
            self.portfolio.fees_paid,
            self.portfolio.round_trips,
            self.portfolio.wins,
            self.portfolio.losses,
        );
        self.ledger.write(json!({
            "ev": "mark",
            "slug": slug,
            "spot": self.spot.mid,
            "spot_src": self.spot.source.as_str(),
            "sigma_1s": self.spot.sigma_1s,
            "fair_up": fair,
            "strike": strike,
            "twap": twap,
            "ttl_s": ttl,
            "books": books_summary,
            "cash": self.portfolio.cash,
            "open_value_bid": open_value,
            "equity": equity,
            "realized": self.portfolio.realized,
            "fees": self.portfolio.fees_paid,
            "round_trips": self.portfolio.round_trips,
            "wins": self.portfolio.wins,
            "losses": self.portfolio.losses,
        }));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fair_is_monotone_in_spot() {
        let base = FairInputs {
            spot: 60_000.0,
            strike: 60_000.0,
            twap_avg: 60_000.0,
            twap_wsum_s: 300.0,
            ttl_s: 600.0,
            sigma_1s: 2e-4,
            vol_mult: 1.0,
        };
        let p_mid = fair_up(&base);
        assert!((p_mid - 0.5).abs() < 0.02);
        let p_up = fair_up(&FairInputs { spot: 60_120.0, ..base });
        // fresh twap_avg unchanged, spot jumped +20bps
        assert!(p_up > p_mid + 0.05, "p_up={p_up} p_mid={p_mid}");
        let p_dn = fair_up(&FairInputs { spot: 59_880.0, ..base });
        assert!(p_dn < p_mid - 0.05);
    }

    #[test]
    fn twap_lock_near_end() {
        // 13 of 15 minutes elapsed with TWAP well above strike: nearly decided,
        // even if spot dips slightly.
        let p = fair_up(&FairInputs {
            spot: 59_990.0,
            strike: 60_000.0,
            twap_avg: 60_150.0,
            twap_wsum_s: 780.0,
            ttl_s: 120.0,
            sigma_1s: 2e-4,
            vol_mult: 1.0,
        });
        assert!(p > 0.95, "p={p}");
    }

    #[test]
    fn degenerate_cases_step() {
        let p = fair_up(&FairInputs {
            spot: 60_010.0,
            strike: 60_000.0,
            twap_avg: 0.0,
            twap_wsum_s: 0.0,
            ttl_s: 0.0,
            sigma_1s: 2e-4,
            vol_mult: 1.0,
        });
        assert!(p > 0.99);
    }

    #[test]
    fn buy_price_cap_respects_fee() {
        let rate = 0.10; // 1000 bps
        let fair = 0.90;
        let min_edge = 0.03;
        let p = max_buy_price_for_edge(fair, min_edge, rate);
        let cost = p + rate * p.min(1.0 - p);
        assert!((cost - (fair - min_edge)).abs() < 1e-9, "p={p} cost={cost}");
        // below 0.5 branch
        let p2 = max_buy_price_for_edge(0.40, 0.03, rate);
        let cost2 = p2 + rate * p2.min(1.0 - p2);
        assert!((cost2 - 0.37).abs() < 1e-9);
        // no fee
        assert!((max_buy_price_for_edge(0.40, 0.03, 0.0) - 0.37).abs() < 1e-9);
        // hopeless
        assert_eq!(max_buy_price_for_edge(0.02, 0.03, rate), 0.0);
    }

    #[test]
    fn book_anchor_cancels_absolute_disagreement() {
        // Model says 0.88 absolute, market mid says 0.62: in anchored mode the
        // target moves the book only by the model's delta, not to its level.
        assert!((anchored_target(0.62, 0.06) - 0.68).abs() < 1e-12);
        assert!((anchored_target(0.62, -0.06) - 0.56).abs() < 1e-12);
        // clamped at the extremes
        assert_eq!(anchored_target(0.985, 0.05), 0.99);
        assert_eq!(anchored_target(0.02, -0.05), 0.01);
    }

    #[test]
    fn sell_net_deducts_fee() {
        assert!((sell_net_per_share(0.90, 1000) - (0.90 - 0.01)).abs() < 1e-12);
        assert!((sell_net_per_share(0.40, 1000) - (0.40 - 0.04)).abs() < 1e-12);
    }
}
