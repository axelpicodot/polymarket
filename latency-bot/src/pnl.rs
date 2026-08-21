use crate::types::{BookTop, Outcome};
use crate::util::now_ms;
use anyhow::{Context, Result};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::Write;
use std::path::Path;

pub struct Ledger {
    file: Option<std::fs::File>,
    pub path: String,
}

impl Ledger {
    pub fn new(path: &str) -> Result<Ledger> {
        if let Some(dir) = Path::new(path).parent() {
            if !dir.as_os_str().is_empty() {
                std::fs::create_dir_all(dir).with_context(|| format!("mkdir {dir:?}"))?;
            }
        }
        let file = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(path)
            .with_context(|| format!("opening ledger {path}"))?;
        Ok(Ledger { file: Some(file), path: path.to_string() })
    }

    pub fn write(&mut self, mut ev: Value) {
        if let Some(obj) = ev.as_object_mut() {
            obj.insert("ts".into(), json!(now_ms()));
        }
        if let Some(f) = &mut self.file {
            let _ = writeln!(f, "{ev}");
            let _ = f.flush();
        }
    }
}

#[derive(Clone, Debug)]
pub struct Position {
    #[allow(dead_code)]
    pub outcome: Outcome,
    pub shares: f64,
    pub cost_usdc: f64, // ex-fee cost basis
    #[allow(dead_code)]
    pub entry_ms: u64,
}

impl Position {
    pub fn avg_cost(&self) -> f64 {
        if self.shares > 0.0 {
            self.cost_usdc / self.shares
        } else {
            0.0
        }
    }
}

pub struct Portfolio {
    pub cash: f64,
    pub realized: f64,
    pub fees_paid: f64,
    pub positions: HashMap<String, Position>, // token -> position
    pub round_trips: u32,
    pub wins: u32,
    pub losses: u32,
    pub consecutive_losses: u32,
    pub day_start_ms: u64,
    pub day_realized: f64,
}

impl Portfolio {
    pub fn new(bankroll: f64) -> Portfolio {
        Portfolio {
            cash: bankroll,
            realized: 0.0,
            fees_paid: 0.0,
            positions: HashMap::new(),
            round_trips: 0,
            wins: 0,
            losses: 0,
            consecutive_losses: 0,
            day_start_ms: now_ms(),
            day_realized: 0.0,
        }
    }

    pub fn roll_day_if_needed(&mut self) {
        if now_ms().saturating_sub(self.day_start_ms) > 24 * 3600 * 1000 {
            self.day_start_ms = now_ms();
            self.day_realized = 0.0;
        }
    }

    pub fn open_cost(&self) -> f64 {
        self.positions.values().map(|p| p.cost_usdc).sum()
    }

    pub fn on_buy_fill(
        &mut self,
        token: &str,
        outcome: Outcome,
        shares: f64,
        price: f64,
        fee: f64,
    ) {
        let cost = shares * price;
        self.cash -= cost + fee;
        self.fees_paid += fee;
        let pos = self.positions.entry(token.to_string()).or_insert(Position {
            outcome,
            shares: 0.0,
            cost_usdc: 0.0,
            entry_ms: now_ms(),
        });
        pos.shares += shares;
        pos.cost_usdc += cost;
    }

    /// Returns the realized pnl of this (partial) close.
    pub fn on_sell_fill(&mut self, token: &str, shares: f64, price: f64, fee: f64) -> f64 {
        let proceeds = shares * price;
        self.cash += proceeds - fee;
        self.fees_paid += fee;
        let mut pnl = proceeds - fee;
        let mut closed_all = false;
        if let Some(pos) = self.positions.get_mut(token) {
            let close = shares.min(pos.shares);
            let basis = pos.avg_cost() * close;
            pos.shares -= close;
            pos.cost_usdc -= basis;
            pnl = proceeds - fee - basis;
            if pos.shares <= 1e-9 {
                closed_all = true;
            }
        }
        if closed_all {
            self.positions.remove(token);
            self.book_round_trip(pnl);
        }
        self.realized += pnl;
        self.day_realized += pnl;
        pnl
    }

    /// Settle both tokens of a resolved market. Winning shares pay $1, losing
    /// shares pay $0 (no fee on resolution). Returns (token, shares, pnl) rows.
    pub fn resolve_market(
        &mut self,
        up_token: &str,
        down_token: &str,
        up_wins: bool,
    ) -> Vec<(String, f64, f64)> {
        let mut out = Vec::new();
        for (token, wins) in [(up_token, up_wins), (down_token, !up_wins)] {
            if let Some(pos) = self.positions.remove(token) {
                let payout = if wins { pos.shares } else { 0.0 };
                let pnl = payout - pos.cost_usdc;
                self.cash += payout;
                self.realized += pnl;
                self.day_realized += pnl;
                self.book_round_trip(pnl);
                out.push((token.to_string(), pos.shares, pnl));
            }
        }
        out
    }

    fn book_round_trip(&mut self, pnl: f64) {
        self.round_trips += 1;
        if pnl >= 0.0 {
            self.wins += 1;
            self.consecutive_losses = 0;
        } else {
            self.losses += 1;
            self.consecutive_losses += 1;
        }
    }

    /// Mark open positions at best bid (0 when no book/bid).
    pub fn open_value(&self, books: &HashMap<String, BookTop>) -> f64 {
        self.positions
            .iter()
            .map(|(token, pos)| {
                books
                    .get(token)
                    .and_then(|b| b.best_bid())
                    .map(|l| l.price * pos.shares)
                    .unwrap_or(0.0)
            })
            .sum()
    }
}

// ---------------------------------------------------------------------------
// Report over the JSONL ledger
// ---------------------------------------------------------------------------

pub fn report(path: &str) -> Result<String> {
    let raw = std::fs::read_to_string(path).with_context(|| format!("reading {path}"))?;
    let mut n_signals = 0u64;
    let mut n_entries = 0u64;
    let mut n_exits = 0u64;
    let mut n_resolves = 0u64;
    let mut gross_bought = 0.0f64;
    let mut fees = 0.0f64;
    let mut realized = 0.0f64;
    let mut curve = Vec::new();
    let mut wins = 0u64;
    let mut losses = 0u64;
    let mut edges: Vec<f64> = Vec::new();
    let mut latencies: Vec<f64> = Vec::new();
    let mut stale: Vec<f64> = Vec::new();
    let mut last_rows: Vec<String> = Vec::new();

    for line in raw.lines() {
        let Ok(v) = serde_json::from_str::<Value>(line) else { continue };
        match v["ev"].as_str().unwrap_or("") {
            "signal" => {
                n_signals += 1;
                if let Some(e) = v["edge"].as_f64() {
                    edges.push(e);
                }
                if let Some(s) = v["book_age_ms"].as_f64() {
                    stale.push(s);
                }
            }
            "fill" => {
                let side = v["side"].as_str().unwrap_or("");
                let shares = v["shares"].as_f64().unwrap_or(0.0);
                let price = v["price"].as_f64().unwrap_or(0.0);
                fees += v["fee"].as_f64().unwrap_or(0.0);
                if let Some(l) = v["latency_ms"].as_f64() {
                    latencies.push(l);
                }
                if side == "BUY" {
                    n_entries += 1;
                    gross_bought += shares * price;
                } else {
                    n_exits += 1;
                }
                if let Some(pnl) = v["pnl"].as_f64() {
                    realized += pnl;
                    curve.push(realized);
                    if pnl >= 0.0 { wins += 1 } else { losses += 1 }
                }
                last_rows.push(format!(
                    "{} {} {:>7.2} sh @ {:.3} fee {:.3} pnl {}",
                    v["ts"].as_u64().unwrap_or(0),
                    side,
                    shares,
                    price,
                    v["fee"].as_f64().unwrap_or(0.0),
                    v["pnl"].as_f64().map(|p| format!("{p:+.3}")).unwrap_or_else(|| "-".into()),
                ));
            }
            "resolve" => {
                n_resolves += 1;
                if let Some(pnl) = v["pnl"].as_f64() {
                    realized += pnl;
                    curve.push(realized);
                    if pnl >= 0.0 { wins += 1 } else { losses += 1 }
                    last_rows.push(format!(
                        "{} RESOLVE {} {} pnl {pnl:+.3}",
                        v["ts"].as_u64().unwrap_or(0),
                        v["outcome"].as_str().unwrap_or("?"),
                        v["winner"].as_str().unwrap_or("?"),
                    ));
                }
            }
            _ => {}
        }
    }

    let max_dd = {
        let mut peak = f64::MIN;
        let mut dd = 0.0f64;
        for x in &curve {
            peak = peak.max(*x);
            dd = dd.min(*x - peak);
        }
        dd
    };
    let avg = |v: &Vec<f64>| if v.is_empty() { 0.0 } else { v.iter().sum::<f64>() / v.len() as f64 };
    let closed = wins + losses;
    let winrate = if closed > 0 { 100.0 * wins as f64 / closed as f64 } else { 0.0 };

    let mut out = String::new();
    out.push_str(&format!("Ledger: {path}\n"));
    out.push_str(&format!(
        "Signals: {n_signals}   Entries: {n_entries}   Exits: {n_exits}   Resolutions: {n_resolves}\n"
    ));
    out.push_str(&format!(
        "Closed trades: {closed}   Wins: {wins}   Losses: {losses}   Win rate: {winrate:.1}%\n"
    ));
    out.push_str(&format!(
        "Realized PnL (net of fees): {realized:+.3} USDC   Fees paid: {fees:.3} USDC   Gross bought: {gross_bought:.2} USDC\n"
    ));
    out.push_str(&format!("Max drawdown (realized curve): {max_dd:.3} USDC\n"));
    out.push_str(&format!(
        "Avg signalled edge: {:.3}   Avg book staleness at signal: {:.0} ms   Avg exec latency: {:.0} ms\n",
        avg(&edges),
        avg(&stale),
        avg(&latencies)
    ));
    if !last_rows.is_empty() {
        out.push_str("\nLast trades:\n");
        for row in last_rows.iter().rev().take(20).rev() {
            out.push_str(&format!("  {row}\n"));
        }
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn portfolio_round_trip_math() {
        let mut p = Portfolio::new(100.0);
        p.on_buy_fill("tokU", Outcome::Up, 20.0, 0.50, 0.5);
        assert!((p.cash - (100.0 - 10.0 - 0.5)).abs() < 1e-9);
        assert!((p.open_cost() - 10.0).abs() < 1e-9);
        // sell all at 0.60 with 0.3 fee: pnl = 12 - 0.3 - 10 = 1.7
        let pnl = p.on_sell_fill("tokU", 20.0, 0.60, 0.3);
        assert!((pnl - 1.7).abs() < 1e-9);
        assert_eq!(p.round_trips, 1);
        assert_eq!(p.wins, 1);
        assert!(p.positions.is_empty());
        assert!((p.cash - (89.5 + 11.7)).abs() < 1e-9);
    }

    #[test]
    fn resolution_settles_both_sides() {
        let mut p = Portfolio::new(100.0);
        p.on_buy_fill("tokU", Outcome::Up, 10.0, 0.80, 0.2);
        p.on_buy_fill("tokD", Outcome::Down, 5.0, 0.30, 0.1);
        let rows = p.resolve_market("tokU", "tokD", true);
        assert_eq!(rows.len(), 2);
        // UP wins: +10 payout − 8 cost = +2 ; DOWN loses: −1.5
        let pnl_sum: f64 = rows.iter().map(|r| r.2).sum();
        assert!((pnl_sum - 0.5).abs() < 1e-9);
        assert_eq!(p.round_trips, 2);
        assert_eq!(p.wins, 1);
        assert_eq!(p.losses, 1);
        assert_eq!(p.consecutive_losses, 1);
    }
}
