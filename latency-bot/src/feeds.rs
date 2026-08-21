use crate::config::Config;
use crate::net;
use crate::types::{Spot, SpotSource};
use crate::util::{jnum, now_ms};
use anyhow::{anyhow, Result};
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use std::collections::VecDeque;
use std::time::Duration;
use tokio::sync::watch;
use tokio_tungstenite::tungstenite::Message;

struct VolEstimator {
    ewma_var: f64, // variative of 1s log-returns
    lambda: f64,
    last_sample: Option<f64>,
    samples: u64,
}

impl VolEstimator {
    fn new(halflife_s: f64, seed_sigma_1s: f64) -> Self {
        let lambda = (-(2.0f64.ln()) / halflife_s.max(1.0)).exp();
        VolEstimator {
            ewma_var: seed_sigma_1s * seed_sigma_1s,
            lambda,
            last_sample: None,
            samples: 0,
        }
    }
    fn on_second(&mut self, mid: f64) {
        if mid <= 0.0 {
            return;
        }
        if let Some(prev) = self.last_sample {
            let r = (mid / prev).ln();
            self.ewma_var = self.lambda * self.ewma_var + (1.0 - self.lambda) * r * r;
            self.samples += 1;
        }
        self.last_sample = Some(mid);
    }
    fn sigma_1s(&self) -> f64 {
        self.ewma_var.max(1e-12).sqrt()
    }
    fn seed_from_variance_1s(&mut self, var_1s: f64) {
        if var_1s > 0.0 {
            self.ewma_var = var_1s;
        }
    }
}

/// Seed the vol estimator from recent 1m klines (public data mirror).
async fn seed_vol(client: &reqwest::Client, rest_base: &str) -> Result<f64> {
    let url = format!("{rest_base}/api/v3/klines?symbol=BTCUSDT&interval=1m&limit=120");
    let rows: Value = client.get(&url).send().await?.error_for_status()?.json().await?;
    let rows = rows.as_array().ok_or_else(|| anyhow!("klines not array"))?;
    let closes: Vec<f64> = rows.iter().filter_map(|r| jnum(&r[4])).collect();
    if closes.len() < 30 {
        return Err(anyhow!("not enough klines"));
    }
    let rets: Vec<f64> = closes.windows(2).map(|w| (w[1] / w[0]).ln()).collect();
    let mean = rets.iter().sum::<f64>() / rets.len() as f64;
    let var_1m =
        rets.iter().map(|r| (r - mean) * (r - mean)).sum::<f64>() / (rets.len() - 1) as f64;
    Ok(var_1m / 60.0) // per-second variance
}

struct SpotState {
    mid: f64,
    last_book_ms: u64,
    ring: VecDeque<(u64, f64)>,
    vol: VolEstimator,
    seq: u64,
    jump_window_ms: u64,
}

impl SpotState {
    fn on_mid(&mut self, mid: f64, source: SpotSource, tx: &watch::Sender<Spot>) {
        if mid <= 0.0 || !mid.is_finite() {
            return;
        }
        let ts = now_ms();
        self.mid = mid;
        self.seq += 1;
        self.ring.push_back((ts, mid));
        let horizon = ts.saturating_sub(self.jump_window_ms.max(500) * 4);
        while self.ring.front().map(|(t, _)| *t < horizon).unwrap_or(false) {
            self.ring.pop_front();
        }
        let jump_ret = self.jump_ret(ts);
        let _ = tx.send(Spot {
            mid,
            ts_ms: ts,
            sigma_1s: self.vol.sigma_1s(),
            jump_ret,
            source,
            seq: self.seq,
        });
    }

    fn jump_ret(&self, now: u64) -> f64 {
        let target = now.saturating_sub(self.jump_window_ms);
        // oldest sample at or after target; ring is time-ordered
        let base = self
            .ring
            .iter()
            .find(|(t, _)| *t >= target)
            .or_else(|| self.ring.front())
            .map(|(_, m)| *m);
        match base {
            Some(b) if b > 0.0 && self.mid > 0.0 => (self.mid / b).ln(),
            _ => 0.0,
        }
    }
}

/// Runs forever: connects to the first healthy spot source, publishes ticks,
/// rotates to the next source on failure.
pub async fn run_spot_feed(cfg: Config, tx: watch::Sender<Spot>) {
    let client = match net::http_client(10) {
        Ok(c) => c,
        Err(e) => {
            tracing::error!("spot feed http client: {e}");
            return;
        }
    };

    let mut state = SpotState {
        mid: 0.0,
        last_book_ms: 0,
        ring: VecDeque::with_capacity(4096),
        vol: VolEstimator::new(cfg.signal.vol_halflife_s, cfg.signal.vol_seed_1s),
        seq: 0,
        jump_window_ms: cfg.signal.jump_window_ms,
    };

    match seed_vol(&client, &cfg.endpoints.binance_vision_rest).await {
        Ok(var_1s) => {
            state.vol.seed_from_variance_1s(var_1s);
            tracing::info!(
                "vol seeded from klines: sigma_1s = {:.5}% ",
                state.vol.sigma_1s() * 100.0
            );
        }
        Err(e) => tracing::warn!("vol seed failed ({e}); using default sigma_1s"),
    }

    let sources: Vec<SpotSource> = cfg
        .endpoints
        .spot_sources
        .iter()
        .filter_map(|s| match s.as_str() {
            "binance" => Some(SpotSource::Binance),
            "binance-vision" => Some(SpotSource::BinanceVision),
            "coinbase" => Some(SpotSource::Coinbase),
            other => {
                tracing::warn!("unknown spot source '{other}' ignored");
                None
            }
        })
        .collect();
    let sources = if sources.is_empty() { vec![SpotSource::Coinbase] } else { sources };

    let mut idx = 0usize;
    loop {
        let source = sources[idx % sources.len()];
        let url = match source {
            SpotSource::Binance => cfg.endpoints.binance_ws.clone(),
            SpotSource::BinanceVision => cfg.endpoints.binance_vision_ws.clone(),
            SpotSource::Coinbase => cfg.endpoints.coinbase_ws.clone(),
        };
        tracing::info!("spot feed: connecting to {} ({url})", source.as_str());
        match run_source(source, &url, &mut state, &tx).await {
            Ok(()) => {}
            Err(e) => tracing::warn!("spot feed {}: {e}", source.as_str()),
        }
        idx += 1;
        tokio::time::sleep(Duration::from_millis(if idx % sources.len() == 0 {
            3_000
        } else {
            500
        }))
        .await;
    }
}

async fn run_source(
    source: SpotSource,
    url: &str,
    state: &mut SpotState,
    tx: &watch::Sender<Spot>,
) -> Result<()> {
    let mut ws = net::connect_ws(url).await?;

    if source == SpotSource::Coinbase {
        let sub = json!({
            "type": "subscribe",
            "product_ids": ["BTC-USD"],
            "channels": ["ticker", "heartbeat"]
        })
        .to_string();
        ws.send(Message::Text(sub)).await?;
    }

    let mut vol_tick = tokio::time::interval(Duration::from_secs(1));
    let mut last_data = now_ms();

    loop {
        tokio::select! {
            _ = vol_tick.tick() => {
                if state.mid > 0.0 {
                    state.vol.on_second(state.mid);
                }
                if now_ms().saturating_sub(last_data) > 10_000 {
                    return Err(anyhow!("no data for 10s"));
                }
            }
            frame = ws.next() => {
                let Some(frame) = frame else { return Err(anyhow!("stream ended")) };
                match frame? {
                    Message::Text(text) => {
                        let Ok(v) = serde_json::from_str::<Value>(&text) else { continue };
                        match source {
                            SpotSource::Binance | SpotSource::BinanceVision => {
                                let data = if v["data"].is_object() { &v["data"] } else { &v };
                                if let (Some(b), Some(a)) = (jnum(&data["b"]), jnum(&data["a"])) {
                                    last_data = now_ms();
                                    state.last_book_ms = last_data;
                                    state.on_mid(0.5 * (b + a), source, tx);
                                } else if data["e"].as_str() == Some("aggTrade") {
                                    if let Some(p) = jnum(&data["p"]) {
                                        last_data = now_ms();
                                        // trades drive mid only when book ticker is quiet
                                        if last_data.saturating_sub(state.last_book_ms) > 2_000 {
                                            state.on_mid(p, source, tx);
                                        }
                                    }
                                }
                            }
                            SpotSource::Coinbase => {
                                if v["type"].as_str() == Some("ticker") {
                                    last_data = now_ms();
                                    let mid = match (jnum(&v["best_bid"]), jnum(&v["best_ask"])) {
                                        (Some(b), Some(a)) if b > 0.0 && a > 0.0 => 0.5 * (b + a),
                                        _ => jnum(&v["price"]).unwrap_or(0.0),
                                    };
                                    state.on_mid(mid, source, tx);
                                } else if v["type"].as_str() == Some("error") {
                                    return Err(anyhow!("coinbase error: {v}"));
                                }
                            }
                        }
                    }
                    Message::Ping(p) => { ws.send(Message::Pong(p)).await?; }
                    Message::Close(_) => return Err(anyhow!("closed by server")),
                    _ => {}
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn vol_estimator_converges() {
        let mut v = VolEstimator::new(60.0, 0.0002);
        let mut price = 50_000.0;
        // alternate +/- 0.05% per second: sigma should approach 5e-4
        for i in 0..2_000 {
            price *= if i % 2 == 0 { 1.0005 } else { 1.0 / 1.0005 };
            v.on_second(price);
        }
        let s = v.sigma_1s();
        assert!(s > 3e-4 && s < 7e-4, "sigma_1s={s}");
    }

    #[test]
    fn jump_ret_uses_window() {
        let (tx, _rx) = watch::channel(Spot::default());
        let mut st = SpotState {
            mid: 0.0,
            last_book_ms: 0,
            ring: VecDeque::new(),
            vol: VolEstimator::new(60.0, 2e-4),
            seq: 0,
            jump_window_ms: 2_000,
        };
        st.on_mid(100.0, SpotSource::Coinbase, &tx);
        st.on_mid(100.5, SpotSource::Coinbase, &tx);
        // ring entries share ~the same timestamp in tests; jump ≈ ln(100.5/100)
        let j = st.jump_ret(now_ms());
        assert!((j - (100.5f64 / 100.0).ln()).abs() < 1e-9);
    }
}
