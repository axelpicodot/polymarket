use anyhow::{Context, Result};
use serde::Deserialize;
use std::path::Path;

#[derive(Clone, Debug, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct Config {
    /// "paper" (default) or "live". Live additionally requires --live on the CLI
    /// and POLY_PRIVATE_KEY in the environment.
    pub mode: String,

    pub endpoints: Endpoints,
    pub market: MarketCfg,
    pub signal: SignalCfg,
    pub risk: RiskCfg,
    pub paper: PaperCfg,
    pub live: LiveCfg,
    pub data: DataCfg,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct Endpoints {
    pub gamma: String,
    pub clob: String,
    pub clob_ws: String,
    /// Spot sources tried in order; rotates to the next on failure.
    pub spot_sources: Vec<String>,
    pub binance_ws: String,
    pub binance_vision_ws: String,
    pub coinbase_ws: String,
    /// REST used to seed volatility / strike / partial TWAP when joining a
    /// window late (public market data mirror, works in most regions).
    pub binance_vision_rest: String,
}

impl Default for Endpoints {
    fn default() -> Self {
        Endpoints {
            gamma: "https://gamma-api.polymarket.com".into(),
            clob: "https://clob.polymarket.com".into(),
            clob_ws: "wss://ws-subscriptions-clob.polymarket.com/ws/market".into(),
            spot_sources: vec!["binance".into(), "binance-vision".into(), "coinbase".into()],
            binance_ws: "wss://stream.binance.com:9443/stream?streams=btcusdt@bookTicker/btcusdt@aggTrade".into(),
            binance_vision_ws: "wss://data-stream.binance.vision/stream?streams=btcusdt@bookTicker/btcusdt@aggTrade".into(),
            coinbase_ws: "wss://ws-feed.exchange.coinbase.com".into(),
            binance_vision_rest: "https://data-api.binance.vision".into(),
        }
    }
}

#[derive(Clone, Debug, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct MarketCfg {
    /// Slug prefix of the recurring series; full slug = "{prefix}-{unix_window_start}".
    pub slug_prefix: String,
    /// Window length in seconds (900 = 15 minutes).
    pub period_s: u64,
    /// Optional: pin one exact market slug instead of rolling discovery.
    pub pin_slug: Option<String>,
    /// How often to re-poll Gamma discovery (seconds).
    pub discovery_interval_s: u64,
    /// Skip the window entirely if we join after this fraction has elapsed and
    /// cannot seed the partial TWAP from candles.
    pub max_unseeded_join_frac: f64,
}

impl Default for MarketCfg {
    fn default() -> Self {
        MarketCfg {
            slug_prefix: "btc-updown-15m".into(),
            period_s: 900,
            pin_slug: None,
            discovery_interval_s: 20,
            max_unseeded_join_frac: 0.25,
        }
    }
}

#[derive(Clone, Debug, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct SignalCfg {
    /// Minimum net edge (fair value − ask − taker fee), in probability points.
    /// 0.03 = 3 cents per $1 share.
    pub min_edge: f64,
    /// Sanity cap: a net edge larger than this is treated as suspect (bad
    /// strike/vol input or broken book) and skipped instead of traded.
    pub max_edge: f64,
    /// "book" (default): pure latency mode — entry compares the book's own
    /// (stale) mid plus the model's fair-value *move* since the spot jump, so
    /// absolute model-vs-market disagreement cancels out.
    /// "model": trade the absolute fair value vs the book (model-confident mode).
    pub anchor: String,
    /// In "book" anchor mode: veto an entry when the absolute model says we'd
    /// be overpaying by more than this, even if the book lags the move.
    pub fair_veto: f64,
    /// Only evaluate entries within `jump_arm_ms` after a spot move of at least
    /// `jump_bps` basis points over `jump_window_ms` (the latency trigger).
    pub require_jump: bool,
    pub jump_bps: f64,
    pub jump_window_ms: u64,
    pub jump_arm_ms: u64,
    /// Volatility multiplier applied to realized vol (markets price fat tails).
    pub vol_mult: f64,
    /// Seed for sigma_1s (relative per sqrt-second) before enough data.
    pub vol_seed_1s: f64,
    /// EWMA half-life for realized vol, seconds.
    pub vol_halflife_s: f64,
    /// Don't enter within the first N seconds of a window (strike uncertainty).
    pub min_elapsed_s: f64,
    /// Don't enter with less than N seconds to expiry.
    pub min_ttl_s: f64,
    /// Take profit: sell when walk-sell proceeds (net of fee) exceed cost by this.
    pub take_profit: f64,
    /// Stop: sell when fair value drops this far below our entry cost.
    pub stop_loss_fair: f64,
    /// Price stop: sell when net sale proceeds fall this far below entry cost.
    pub stop_loss_price: f64,
    /// With < flatten_ttl_s left: hold to resolution only if fair >= hold_min_fair,
    /// otherwise flatten at market.
    pub flatten_ttl_s: f64,
    pub hold_min_fair: f64,
    /// Max acceptable spread (in price) to consider a book tradable.
    pub max_spread: f64,
    /// Re-evaluation throttle for the hot loop, ms.
    pub eval_throttle_ms: u64,
}

impl Default for SignalCfg {
    fn default() -> Self {
        SignalCfg {
            min_edge: 0.03,
            max_edge: 0.30,
            anchor: "book".into(),
            fair_veto: 0.10,
            require_jump: true,
            jump_bps: 8.0,
            jump_window_ms: 2_000,
            jump_arm_ms: 3_000,
            vol_mult: 1.25,
            vol_seed_1s: 0.0002,
            vol_halflife_s: 300.0,
            min_elapsed_s: 20.0,
            min_ttl_s: 45.0,
            take_profit: 0.02,
            stop_loss_fair: 0.08,
            stop_loss_price: 0.12,
            flatten_ttl_s: 75.0,
            hold_min_fair: 0.80,
            max_spread: 0.08,
            eval_throttle_ms: 25,
        }
    }
}

#[derive(Clone, Debug, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct RiskCfg {
    /// Target notional per entry, USDC.
    pub trade_usdc: f64,
    /// Hard cap on total cost of open positions, USDC.
    pub max_open_usdc: f64,
    /// Max entries per 15-minute window.
    pub max_trades_per_window: u32,
    /// Minimum ms between two entries.
    pub entry_cooldown_ms: u64,
    /// Stop trading for the day when realized PnL <= -this (USDC).
    pub daily_loss_limit: f64,
    /// Pause after N consecutive losing round-trips…
    pub max_consecutive_losses: u32,
    /// …for this many seconds.
    pub loss_pause_s: u64,
}

impl Default for RiskCfg {
    fn default() -> Self {
        RiskCfg {
            trade_usdc: 10.0,
            max_open_usdc: 30.0,
            max_trades_per_window: 4,
            entry_cooldown_ms: 5_000,
            daily_loss_limit: 50.0,
            max_consecutive_losses: 4,
            loss_pause_s: 1_800,
        }
    }
}

#[derive(Clone, Debug, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct PaperCfg {
    /// Simulated order latency (signal -> exchange), ms. The fill is computed
    /// against the book as it stands AFTER this delay — honest adverse selection.
    pub sim_latency_ms: u64,
    /// Starting bankroll for the paper account, USDC.
    pub bankroll: f64,
    /// If true, orders behave like FOK (all-or-nothing at the limit).
    pub all_or_nothing: bool,
}

impl Default for PaperCfg {
    fn default() -> Self {
        PaperCfg { sim_latency_ms: 150, bankroll: 200.0, all_or_nothing: false }
    }
}

#[derive(Clone, Debug, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct LiveCfg {
    /// 0 = EOA, 1 = email/Magic proxy, 2 = browser-wallet proxy (Gnosis safe).
    pub signature_type: u8,
    /// Funder address (your Polymarket profile address for types 1/2).
    /// Overridden by env POLY_FUNDER_ADDRESS.
    pub funder_address: Option<String>,
    /// Extra ticks added to the limit when crossing (protects FOK from misses).
    pub cross_ticks: u32,
    /// Safety valve: refuse any single order above this notional, USDC.
    pub max_order_usdc: f64,
}

impl Default for LiveCfg {
    fn default() -> Self {
        LiveCfg {
            signature_type: 1,
            funder_address: None,
            cross_ticks: 1,
            max_order_usdc: 25.0,
        }
    }
}

#[derive(Clone, Debug, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct DataCfg {
    /// JSONL ledger path (events: signal/fill/exit/resolve/mark…).
    pub ledger_path: String,
    /// Seconds between periodic mark/summary events.
    pub mark_interval_s: u64,
}

impl Default for DataCfg {
    fn default() -> Self {
        DataCfg { ledger_path: "data/ledger.jsonl".into(), mark_interval_s: 60 }
    }
}

impl Default for Config {
    fn default() -> Self {
        Config {
            mode: "paper".into(),
            endpoints: Endpoints::default(),
            market: MarketCfg::default(),
            signal: SignalCfg::default(),
            risk: RiskCfg::default(),
            paper: PaperCfg::default(),
            live: LiveCfg::default(),
            data: DataCfg::default(),
        }
    }
}

impl Config {
    pub fn load(path: &str) -> Result<Config> {
        if !Path::new(path).exists() {
            tracing::warn!("config file {path} not found — using built-in defaults (paper mode)");
            return Ok(Config::default());
        }
        let raw = std::fs::read_to_string(path).with_context(|| format!("reading {path}"))?;
        let cfg: Config = toml::from_str(&raw).with_context(|| format!("parsing {path}"))?;
        Ok(cfg)
    }

    pub fn is_live(&self) -> bool {
        self.mode.eq_ignore_ascii_case("live")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn defaults_are_sane() {
        let c = Config::default();
        assert_eq!(c.mode, "paper");
        assert!(c.signal.min_edge > 0.0);
        assert!(c.market.period_s == 900);
    }

    #[test]
    fn parses_partial_toml() {
        let c: Config = toml::from_str(
            r#"
mode = "paper"
[signal]
min_edge = 0.05
[risk]
trade_usdc = 5.0
"#,
        )
        .unwrap();
        assert!((c.signal.min_edge - 0.05).abs() < 1e-12);
        assert!((c.risk.trade_usdc - 5.0).abs() < 1e-12);
        // untouched sections keep defaults
        assert_eq!(c.market.slug_prefix, "btc-updown-15m");
    }
}
