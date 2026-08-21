use crate::config::Config;
use crate::types::MarketInfo;
use crate::util::{jnum, jstr, now_ms, now_s};
use anyhow::{anyhow, Context, Result};
use serde_json::Value;

fn parse_iso_ms(s: &str) -> Option<u64> {
    chrono::DateTime::parse_from_rfc3339(s)
        .ok()
        .map(|dt| dt.timestamp_millis().max(0) as u64)
}

/// Parse one Gamma market object into MarketInfo (without CLOB enrichment).
fn parse_gamma_market(m: &Value, fallback_window_start_ms: Option<u64>) -> Result<MarketInfo> {
    let slug = jstr(&m["slug"]).unwrap_or_default();
    let question = jstr(&m["question"]).unwrap_or_default();
    let condition_id =
        jstr(&m["conditionId"]).ok_or_else(|| anyhow!("market {slug}: missing conditionId"))?;

    let outcomes: Vec<String> = match &m["outcomes"] {
        Value::String(s) => serde_json::from_str(s).unwrap_or_default(),
        Value::Array(a) => a.iter().filter_map(jstr).collect(),
        _ => vec![],
    };
    let tokens: Vec<String> = match &m["clobTokenIds"] {
        Value::String(s) => serde_json::from_str(s).unwrap_or_default(),
        Value::Array(a) => a.iter().filter_map(jstr).collect(),
        _ => vec![],
    };
    if outcomes.len() != 2 || tokens.len() != 2 {
        return Err(anyhow!("market {slug}: expected 2 outcomes/tokens"));
    }
    let up_idx = if outcomes[0].to_lowercase().starts_with('u')
        || outcomes[0].to_lowercase() == "yes"
    {
        0
    } else {
        1
    };

    let end_ms = jstr(&m["endDate"])
        .and_then(|s| parse_iso_ms(&s))
        .ok_or_else(|| anyhow!("market {slug}: bad endDate"))?;
    // Window start: eventStartTime when present, else slug suffix, else end - period.
    let window_start_ms = jstr(&m["eventStartTime"])
        .and_then(|s| parse_iso_ms(&s))
        .or_else(|| {
            slug.rsplit('-')
                .next()
                .and_then(|t| t.parse::<u64>().ok())
                .map(|s| s * 1000)
        })
        .or(fallback_window_start_ms)
        .ok_or_else(|| anyhow!("market {slug}: cannot determine window start"))?;

    Ok(MarketInfo {
        slug,
        question,
        condition_id,
        up_token: tokens[up_idx].clone(),
        down_token: tokens[1 - up_idx].clone(),
        window_start_ms,
        end_ms,
        neg_risk: m["negRisk"].as_bool().unwrap_or(false),
        tick: jnum(&m["orderPriceMinTickSize"]).unwrap_or(0.01),
        min_order_size: jnum(&m["orderMinSize"]).unwrap_or(5.0),
        taker_fee_bps: 0, // enriched from CLOB below
        accepting: m["acceptingOrders"].as_bool().unwrap_or(false),
    })
}

async fn fetch_by_slug(client: &reqwest::Client, gamma: &str, slug: &str) -> Result<Option<Value>> {
    let url = format!("{gamma}/markets?slug={slug}");
    let resp = client.get(&url).send().await.with_context(|| format!("GET {url}"))?;
    if !resp.status().is_success() {
        return Ok(None);
    }
    let arr: Value = resp.json().await?;
    Ok(arr.as_array().and_then(|a| a.first().cloned()))
}

/// Enrich with authoritative CLOB market parameters (tick, min size, fees, neg_risk).
pub async fn enrich_from_clob(
    client: &reqwest::Client,
    clob: &str,
    info: &mut MarketInfo,
) -> Result<()> {
    let url = format!("{clob}/markets/{}", info.condition_id);
    let m: Value = client
        .get(&url)
        .send()
        .await
        .with_context(|| format!("GET {url}"))?
        .error_for_status()?
        .json()
        .await?;
    if let Some(t) = jnum(&m["minimum_tick_size"]) {
        if t > 0.0 {
            info.tick = t;
        }
    }
    if let Some(s) = jnum(&m["minimum_order_size"]) {
        if s > 0.0 {
            info.min_order_size = s;
        }
    }
    if let Some(f) = jnum(&m["taker_base_fee"]) {
        info.taker_fee_bps = f.max(0.0) as u32;
    }
    if let Some(b) = m["neg_risk"].as_bool() {
        info.neg_risk = b;
    }
    if let Some(b) = m["accepting_orders"].as_bool() {
        info.accepting = b;
    }
    Ok(())
}

/// Find the recurring-window market to trade right now.
///
/// The 15m series uses slugs `btc-updown-15m-{unix}` where unix is the window
/// start aligned to period_s. We look at the current window and the next few
/// (markets are created in advance).
pub async fn find_active(client: &reqwest::Client, cfg: &Config) -> Result<Option<MarketInfo>> {
    let gamma = &cfg.endpoints.gamma;

    if let Some(pin) = &cfg.market.pin_slug {
        if let Some(m) = fetch_by_slug(client, gamma, pin).await? {
            let mut info = parse_gamma_market(&m, None)?;
            enrich_from_clob(client, &cfg.endpoints.clob, &mut info).await.ok();
            return Ok(Some(info));
        }
        return Ok(None);
    }

    let period = cfg.market.period_s.max(60);
    let window = now_s() / period * period;
    let now = now_ms();

    for offset in 0..4u64 {
        let start = window + offset * period;
        let slug = format!("{}-{}", cfg.market.slug_prefix, start);
        let Some(m) = fetch_by_slug(client, gamma, &slug).await? else { continue };
        let mut info = match parse_gamma_market(&m, Some(start * 1000)) {
            Ok(i) => i,
            Err(e) => {
                tracing::warn!("skipping {slug}: {e}");
                continue;
            }
        };
        // Must still be open and end in the future beyond the entry floor.
        if info.end_ms <= now + (cfg.signal.min_ttl_s as u64) * 1000 {
            continue;
        }
        if !info.accepting {
            continue;
        }
        if let Err(e) = enrich_from_clob(client, &cfg.endpoints.clob, &mut info).await {
            tracing::warn!("CLOB enrich failed for {slug}: {e}");
        }
        return Ok(Some(info));
    }
    Ok(None)
}

/// Seed data for a window we joined late: strike (price at window start) and
/// partial TWAP for the elapsed minutes, from Binance Vision 1m klines.
pub struct WindowSeed {
    pub strike: f64,
    /// (average price, weight in seconds) over the already-elapsed portion.
    pub partial_twap: Option<(f64, f64)>,
}

pub async fn seed_window(
    client: &reqwest::Client,
    rest_base: &str,
    window_start_ms: u64,
) -> Result<WindowSeed> {
    let now = now_ms();
    let url = format!(
        "{rest_base}/api/v3/klines?symbol=BTCUSDT&interval=1m&startTime={window_start_ms}&limit=20"
    );
    let rows: Value = client
        .get(&url)
        .send()
        .await
        .with_context(|| format!("GET {url}"))?
        .error_for_status()?
        .json()
        .await?;
    let rows = rows.as_array().ok_or_else(|| anyhow!("klines: not an array"))?;
    if rows.is_empty() {
        return Err(anyhow!("klines: empty response"));
    }
    // Row: [openTime, open, high, low, close, volume, closeTime, ...]
    let first = &rows[0];
    let strike = jnum(&first[1]).ok_or_else(|| anyhow!("klines: bad open"))?;

    // Approximate elapsed TWAP with per-minute (open+close)/2, weighting only
    // fully elapsed minutes.
    let mut num = 0.0f64;
    let mut wsum = 0.0f64;
    for row in rows {
        let open_time = jnum(&row[0]).unwrap_or(0.0) as u64;
        if open_time + 60_000 > now {
            break; // minute not fully elapsed
        }
        let (Some(o), Some(c)) = (jnum(&row[1]), jnum(&row[4])) else { continue };
        num += 0.5 * (o + c) * 60.0;
        wsum += 60.0;
    }
    let partial = if wsum > 0.0 { Some((num / wsum, wsum)) } else { None };
    Ok(WindowSeed { strike, partial_twap: partial })
}
