use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, PartialEq, Eq, Debug, Serialize, Deserialize)]
pub enum Side {
    Buy,
    Sell,
}

impl Side {
    pub fn as_str(&self) -> &'static str {
        match self {
            Side::Buy => "BUY",
            Side::Sell => "SELL",
        }
    }
    pub fn as_u8(&self) -> u8 {
        match self {
            Side::Buy => 0,
            Side::Sell => 1,
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Debug, Serialize, Deserialize, Hash)]
pub enum Outcome {
    Up,
    Down,
}

impl Outcome {
    pub fn as_str(&self) -> &'static str {
        match self {
            Outcome::Up => "UP",
            Outcome::Down => "DOWN",
        }
    }
}

#[derive(Clone, Copy, Debug, Default, Serialize)]
pub struct Level {
    pub price: f64,
    pub size: f64,
}

/// Top-of-book snapshot published to the engine (a handful of levels each side).
#[derive(Clone, Debug, Default)]
pub struct BookTop {
    pub bids: Vec<Level>, // sorted best (highest) first
    pub asks: Vec<Level>, // sorted best (lowest) first
    pub tick: f64,
    /// Exchange-reported timestamp of the last book event (ms), if any.
    pub exch_ts_ms: u64,
    /// Local receive time of the last update (ms).
    pub recv_ms: u64,
}

impl BookTop {
    pub fn best_bid(&self) -> Option<Level> {
        self.bids.first().copied()
    }
    pub fn best_ask(&self) -> Option<Level> {
        self.asks.first().copied()
    }
    pub fn spread(&self) -> Option<f64> {
        match (self.best_bid(), self.best_ask()) {
            (Some(b), Some(a)) => Some(a.price - b.price),
            _ => None,
        }
    }

    /// Average fill price and quantity for buying `size` shares by walking asks
    /// up to `limit` price. Returns (avg_price, filled_size).
    pub fn walk_buy(&self, size: f64, limit: f64) -> (f64, f64) {
        let mut remaining = size;
        let mut cost = 0.0;
        for lvl in &self.asks {
            if lvl.price > limit + 1e-9 || remaining <= 1e-9 {
                break;
            }
            let take = remaining.min(lvl.size);
            cost += take * lvl.price;
            remaining -= take;
        }
        let filled = size - remaining;
        if filled <= 1e-9 {
            (0.0, 0.0)
        } else {
            (cost / filled, filled)
        }
    }

    /// Average fill price and quantity for selling `size` shares by walking bids
    /// down to `limit` price. Returns (avg_price, filled_size).
    pub fn walk_sell(&self, size: f64, limit: f64) -> (f64, f64) {
        let mut remaining = size;
        let mut proceeds = 0.0;
        for lvl in &self.bids {
            if lvl.price < limit - 1e-9 || remaining <= 1e-9 {
                break;
            }
            let take = remaining.min(lvl.size);
            proceeds += take * lvl.price;
            remaining -= take;
        }
        let filled = size - remaining;
        if filled <= 1e-9 {
            (0.0, 0.0)
        } else {
            (proceeds / filled, filled)
        }
    }
}

/// Discovered + enriched market metadata for one 15-minute window.
#[derive(Clone, Debug, Serialize)]
pub struct MarketInfo {
    pub slug: String,
    pub question: String,
    pub condition_id: String,
    pub up_token: String,
    pub down_token: String,
    pub window_start_ms: u64,
    pub end_ms: u64,
    pub neg_risk: bool,
    pub tick: f64,
    pub min_order_size: f64,
    pub taker_fee_bps: u32,
    pub accepting: bool,
}

impl MarketInfo {
    pub fn token_for(&self, o: Outcome) -> &str {
        match o {
            Outcome::Up => &self.up_token,
            Outcome::Down => &self.down_token,
        }
    }
    pub fn outcome_of(&self, token: &str) -> Option<Outcome> {
        if token == self.up_token {
            Some(Outcome::Up)
        } else if token == self.down_token {
            Some(Outcome::Down)
        } else {
            None
        }
    }
    pub fn ttl_s(&self, now_ms: u64) -> f64 {
        (self.end_ms.saturating_sub(now_ms)) as f64 / 1000.0
    }
    pub fn window_s(&self) -> f64 {
        (self.end_ms.saturating_sub(self.window_start_ms)) as f64 / 1000.0
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
pub enum SpotSource {
    Binance,
    BinanceVision,
    Coinbase,
}

impl SpotSource {
    pub fn as_str(&self) -> &'static str {
        match self {
            SpotSource::Binance => "binance",
            SpotSource::BinanceVision => "binance-vision",
            SpotSource::Coinbase => "coinbase",
        }
    }
}

/// Live spot state published by the feed supervisor.
#[derive(Clone, Debug)]
pub struct Spot {
    pub mid: f64,
    pub ts_ms: u64,
    /// EWMA realized volatility of 1s log-returns (per sqrt-second, relative).
    pub sigma_1s: f64,
    /// Return over the configured jump window (e.g. last 2s), signed.
    pub jump_ret: f64,
    pub source: SpotSource,
    /// Number of ticks received (monotone; useful in logs/diagnostics).
    #[allow(dead_code)]
    pub seq: u64,
}

impl Default for Spot {
    fn default() -> Self {
        Spot {
            mid: 0.0,
            ts_ms: 0,
            sigma_1s: 0.0,
            jump_ret: 0.0,
            source: SpotSource::Coinbase,
            seq: 0,
        }
    }
}

/// Events flowing from market-data tasks to the engine.
#[derive(Debug)]
pub enum EngineEvent {
    Book {
        condition_id: String,
        token: String,
        top: BookTop,
    },
    LastTrade {
        condition_id: String,
        token: String,
        price: f64,
    },
    WsAlive {
        #[allow(dead_code)]
        condition_id: String,
    },
}

/// Result of an execution attempt (paper or live).
#[derive(Clone, Debug, Default, Serialize)]
pub struct ExecResult {
    pub filled: f64,
    pub avg_price: f64,
    pub fee_usdc: f64,
    pub order_id: Option<String>,
    pub status: String,
    pub latency_ms: u64,
}

/// Polymarket fee model for the fast crypto markets:
/// fee (in USDC value) = base_rate_bps/10^4 * min(p, 1-p) * shares.
pub fn taker_fee_usdc(fee_bps: u32, price: f64, shares: f64) -> f64 {
    let p = price.clamp(0.0, 1.0);
    (fee_bps as f64 / 10_000.0) * p.min(1.0 - p) * shares
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mk_book() -> BookTop {
        BookTop {
            bids: vec![
                Level { price: 0.48, size: 100.0 },
                Level { price: 0.47, size: 50.0 },
            ],
            asks: vec![
                Level { price: 0.50, size: 10.0 },
                Level { price: 0.51, size: 20.0 },
                Level { price: 0.55, size: 500.0 },
            ],
            tick: 0.01,
            exch_ts_ms: 0,
            recv_ms: 0,
        }
    }

    #[test]
    fn walk_buy_partial_depth() {
        let b = mk_book();
        // 25 shares with limit 0.51: 10@0.50 + 15@0.51
        let (avg, filled) = b.walk_buy(25.0, 0.51);
        assert!((filled - 25.0).abs() < 1e-9);
        let expect = (10.0 * 0.50 + 15.0 * 0.51) / 25.0;
        assert!((avg - expect).abs() < 1e-9);
        // limit below best ask: nothing
        let (_, filled) = b.walk_buy(25.0, 0.49);
        assert_eq!(filled, 0.0);
        // size beyond limit-priced depth: partial
        let (_, filled) = b.walk_buy(100.0, 0.51);
        assert!((filled - 30.0).abs() < 1e-9);
    }

    #[test]
    fn walk_sell_levels() {
        let b = mk_book();
        let (avg, filled) = b.walk_sell(120.0, 0.47);
        assert!((filled - 120.0).abs() < 1e-9);
        let expect = (100.0 * 0.48 + 20.0 * 0.47) / 120.0;
        assert!((avg - expect).abs() < 1e-9);
    }

    #[test]
    fn fee_formula() {
        // 1000 bps * min(0.98, 0.02) * 100 shares = 0.10 * 0.02 * 100 = 0.2 USDC
        assert!((taker_fee_usdc(1000, 0.98, 100.0) - 0.2).abs() < 1e-9);
        // at p=0.5: 0.10*0.5*100 = 5 USDC — fees dominate near mid!
        assert!((taker_fee_usdc(1000, 0.5, 100.0) - 5.0).abs() < 1e-9);
        assert_eq!(taker_fee_usdc(0, 0.5, 100.0), 0.0);
    }
}
