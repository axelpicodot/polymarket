use crate::net;
use crate::signer::{clob_auth_digest, l2_hmac_signature, Wallet};
use crate::types::{BookTop, EngineEvent, Level};
use crate::util::{jnum, jstr, now_ms, now_s};
use anyhow::{anyhow, Context, Result};
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::time::Duration;
use tokio::sync::mpsc;
use tokio_tungstenite::tungstenite::Message;

// ---------------------------------------------------------------------------
// REST
// ---------------------------------------------------------------------------

#[derive(Clone, Debug)]
pub struct ApiCreds {
    pub key: String,
    pub secret: String,
    pub passphrase: String,
}

pub fn parse_rest_book(v: &Value, fallback_tick: f64) -> BookTop {
    let mut top = BookTop { tick: fallback_tick, ..Default::default() };
    let mut bids: Vec<Level> = v["bids"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|l| {
            Some(Level { price: jnum(&l["price"])?, size: jnum(&l["size"])? })
        })
        .filter(|l| l.size > 0.0)
        .collect();
    let mut asks: Vec<Level> = v["asks"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|l| {
            Some(Level { price: jnum(&l["price"])?, size: jnum(&l["size"])? })
        })
        .filter(|l| l.size > 0.0)
        .collect();
    bids.sort_by(|a, b| b.price.partial_cmp(&a.price).unwrap_or(std::cmp::Ordering::Equal));
    asks.sort_by(|a, b| a.price.partial_cmp(&b.price).unwrap_or(std::cmp::Ordering::Equal));
    bids.truncate(10);
    asks.truncate(10);
    top.bids = bids;
    top.asks = asks;
    if let Some(t) = jnum(&v["tick_size"]) {
        if t > 0.0 {
            top.tick = t;
        }
    }
    top.exch_ts_ms = jnum(&v["timestamp"]).unwrap_or(0.0) as u64;
    top.recv_ms = now_ms();
    top
}

pub async fn rest_book(
    client: &reqwest::Client,
    base: &str,
    token_id: &str,
    fallback_tick: f64,
) -> Result<BookTop> {
    let url = format!("{base}/book?token_id={token_id}");
    let v: Value = client
        .get(&url)
        .send()
        .await
        .with_context(|| format!("GET {url}"))?
        .error_for_status()?
        .json()
        .await?;
    Ok(parse_rest_book(&v, fallback_tick))
}

fn l1_headers(wallet: &Wallet) -> Result<Vec<(&'static str, String)>> {
    let ts = now_s();
    let addr = wallet.address_checksummed();
    let digest = clob_auth_digest(&addr, ts, 0)?;
    let sig = wallet.sign_digest(&digest)?;
    Ok(vec![
        ("POLY_ADDRESS", addr),
        ("POLY_SIGNATURE", format!("0x{}", hex::encode(sig))),
        ("POLY_TIMESTAMP", ts.to_string()),
        ("POLY_NONCE", "0".to_string()),
    ])
}

fn parse_creds(v: &Value) -> Option<ApiCreds> {
    let key = jstr(&v["apiKey"]).or_else(|| jstr(&v["key"]))?;
    let secret = jstr(&v["secret"])?;
    let passphrase = jstr(&v["passphrase"])?;
    Some(ApiCreds { key, secret, passphrase })
}

/// Derive existing API creds for this wallet, creating them on first use.
pub async fn derive_or_create_api_key(
    client: &reqwest::Client,
    base: &str,
    wallet: &Wallet,
) -> Result<ApiCreds> {
    // Try derive first (idempotent for existing keys).
    for (method, path) in [("GET", "/auth/derive-api-key"), ("POST", "/auth/api-key")] {
        let url = format!("{base}{path}");
        let mut req = if method == "GET" { client.get(&url) } else { client.post(&url) };
        for (k, v) in l1_headers(wallet)? {
            req = req.header(k, v);
        }
        match req.send().await {
            Ok(resp) if resp.status().is_success() => {
                let v: Value = resp.json().await?;
                if let Some(c) = parse_creds(&v) {
                    tracing::info!("CLOB API creds via {method} {path} (key {}…)", &c.key[..8.min(c.key.len())]);
                    return Ok(c);
                }
                tracing::warn!("{method} {path}: unexpected creds payload: {v}");
            }
            Ok(resp) => {
                let status = resp.status();
                let body = resp.text().await.unwrap_or_default();
                tracing::warn!("{method} {path} -> {status}: {body}");
            }
            Err(e) => tracing::warn!("{method} {path} failed: {e}"),
        }
    }
    Err(anyhow!("could not derive or create CLOB API credentials"))
}

pub struct L2Request<'a> {
    pub method: &'a str,
    pub path: &'a str,
    pub body: String,
}

pub async fn l2_send(
    client: &reqwest::Client,
    base: &str,
    wallet: &Wallet,
    creds: &ApiCreds,
    req: L2Request<'_>,
) -> Result<(reqwest::StatusCode, Value)> {
    let ts = now_s();
    let sig = l2_hmac_signature(&creds.secret, ts, req.method, req.path, &req.body)?;
    let url = format!("{base}{}", req.path);
    let mut r = match req.method {
        "GET" => client.get(&url),
        "POST" => client.post(&url),
        "DELETE" => client.delete(&url),
        m => return Err(anyhow!("unsupported method {m}")),
    };
    r = r
        .header("POLY_ADDRESS", wallet.address_checksummed())
        .header("POLY_SIGNATURE", sig)
        .header("POLY_TIMESTAMP", ts.to_string())
        .header("POLY_API_KEY", creds.key.clone())
        .header("POLY_PASSPHRASE", creds.passphrase.clone())
        .header("Content-Type", "application/json");
    if !req.body.is_empty() {
        r = r.body(req.body.clone());
    }
    let resp = r.send().await.with_context(|| format!("{} {}", req.method, url))?;
    let status = resp.status();
    let text = resp.text().await.unwrap_or_default();
    let v: Value = serde_json::from_str(&text).unwrap_or(Value::String(text));
    Ok((status, v))
}

// ---------------------------------------------------------------------------
// WebSocket book maintenance
// ---------------------------------------------------------------------------

#[derive(Default)]
struct SideBook(BTreeMap<i64, f64>); // price in 1e-6 units -> size

impl SideBook {
    fn set(&mut self, price: f64, size: f64) {
        let key = (price * 1e6).round() as i64;
        if size <= 0.0 {
            self.0.remove(&key);
        } else {
            self.0.insert(key, size);
        }
    }
    fn clear(&mut self) {
        self.0.clear();
    }
}

struct TokenBook {
    bids: SideBook,
    asks: SideBook,
    tick: f64,
    exch_ts_ms: u64,
    has_snapshot: bool,
}

impl TokenBook {
    fn new(tick: f64) -> Self {
        TokenBook {
            bids: SideBook::default(),
            asks: SideBook::default(),
            tick,
            exch_ts_ms: 0,
            has_snapshot: false,
        }
    }

    fn to_top(&self) -> BookTop {
        let bids = self
            .bids
            .0
            .iter()
            .rev()
            .take(10)
            .map(|(k, v)| Level { price: *k as f64 / 1e6, size: *v })
            .collect();
        let asks = self
            .asks
            .0
            .iter()
            .take(10)
            .map(|(k, v)| Level { price: *k as f64 / 1e6, size: *v })
            .collect();
        BookTop { bids, asks, tick: self.tick, exch_ts_ms: self.exch_ts_ms, recv_ms: now_ms() }
    }

    fn apply_snapshot(&mut self, msg: &Value) {
        self.bids.clear();
        self.asks.clear();
        let bids = msg["bids"].as_array().or_else(|| msg["buys"].as_array());
        let asks = msg["asks"].as_array().or_else(|| msg["sells"].as_array());
        for l in bids.into_iter().flatten() {
            if let (Some(p), Some(s)) = (jnum(&l["price"]), jnum(&l["size"])) {
                self.bids.set(p, s);
            }
        }
        for l in asks.into_iter().flatten() {
            if let (Some(p), Some(s)) = (jnum(&l["price"]), jnum(&l["size"])) {
                self.asks.set(p, s);
            }
        }
        if let Some(ts) = jnum(&msg["timestamp"]) {
            self.exch_ts_ms = ts as u64;
        }
        self.has_snapshot = true;
    }

    fn apply_change(&mut self, price: f64, side: &str, size: f64, ts_ms: Option<f64>) {
        match side.to_ascii_uppercase().as_str() {
            "BUY" | "BID" => self.bids.set(price, size),
            "SELL" | "ASK" => self.asks.set(price, size),
            _ => {}
        }
        if let Some(ts) = ts_ms {
            self.exch_ts_ms = ts as u64;
        }
    }
}

pub struct BookTaskCfg {
    pub ws_url: String,
    pub rest_base: String,
    pub condition_id: String,
    pub tokens: Vec<String>,
    pub tick: f64,
}

/// Maintains live books for the given tokens and pushes snapshots to the engine.
/// Reconnects forever until aborted; falls back to REST polling when the WS is
/// quiet so the engine always has a (possibly slower) view.
pub async fn run_book_task(cfg: BookTaskCfg, tx: mpsc::Sender<EngineEvent>) {
    let client = match net::http_client(10) {
        Ok(c) => c,
        Err(e) => {
            tracing::error!("book task http client: {e}");
            return;
        }
    };
    let mut backoff = 1u64;
    loop {
        match run_ws_once(&cfg, &client, &tx).await {
            Ok(()) => backoff = 1,
            Err(e) => {
                tracing::warn!("[{}] book ws error: {e} — reconnecting in {backoff}s", cfg.condition_id);
                // Serve REST snapshots while we wait so the engine isn't blind.
                publish_rest_books(&cfg, &client, &tx).await;
                tokio::time::sleep(Duration::from_secs(backoff)).await;
                backoff = (backoff * 2).min(10);
            }
        }
    }
}

async fn publish_rest_books(
    cfg: &BookTaskCfg,
    client: &reqwest::Client,
    tx: &mpsc::Sender<EngineEvent>,
) {
    for token in &cfg.tokens {
        if let Ok(top) = rest_book(client, &cfg.rest_base, token, cfg.tick).await {
            let _ = tx
                .send(EngineEvent::Book {
                    condition_id: cfg.condition_id.clone(),
                    token: token.clone(),
                    top,
                })
                .await;
        }
    }
}

async fn run_ws_once(
    cfg: &BookTaskCfg,
    client: &reqwest::Client,
    tx: &mpsc::Sender<EngineEvent>,
) -> Result<()> {
    let mut ws = net::connect_ws(&cfg.ws_url).await?;
    let sub = json!({ "type": "market", "assets_ids": cfg.tokens }).to_string();
    ws.send(Message::Text(sub)).await?;
    tracing::info!("[{}] subscribed to {} assets", cfg.condition_id, cfg.tokens.len());

    let mut books: std::collections::HashMap<String, TokenBook> = cfg
        .tokens
        .iter()
        .map(|t| (t.clone(), TokenBook::new(cfg.tick)))
        .collect();

    let mut ping = tokio::time::interval(Duration::from_secs(10));
    let mut rest_fallback = tokio::time::interval(Duration::from_millis(2_000));
    let mut last_msg = now_ms();

    loop {
        tokio::select! {
            _ = ping.tick() => {
                ws.send(Message::Text("PING".into())).await?;
                let _ = tx.send(EngineEvent::WsAlive { condition_id: cfg.condition_id.clone() }).await;
            }
            _ = rest_fallback.tick() => {
                if now_ms().saturating_sub(last_msg) > 3_000 {
                    publish_rest_books(cfg, client, tx).await;
                }
                if now_ms().saturating_sub(last_msg) > 30_000 {
                    return Err(anyhow!("ws silent for 30s"));
                }
            }
            frame = ws.next() => {
                let Some(frame) = frame else { return Err(anyhow!("ws stream ended")) };
                let msg = frame?;
                match msg {
                    Message::Text(text) => {
                        last_msg = now_ms();
                        if text == "PONG" || text.is_empty() {
                            continue;
                        }
                        let Ok(v) = serde_json::from_str::<Value>(&text) else { continue };
                        let events: Vec<Value> = match v {
                            Value::Array(a) => a,
                            other => vec![other],
                        };
                        let mut touched: Vec<String> = Vec::new();
                        for ev in &events {
                            apply_event(ev, &mut books, &mut touched);
                        }
                        touched.sort();
                        touched.dedup();
                        for token in touched {
                            if let Some(tb) = books.get(&token) {
                                if tb.has_snapshot {
                                    let _ = tx.send(EngineEvent::Book {
                                        condition_id: cfg.condition_id.clone(),
                                        token: token.clone(),
                                        top: tb.to_top(),
                                    }).await;
                                }
                            }
                        }
                        // last_trade_price events (informational)
                        for ev in &events {
                            if ev["event_type"].as_str() == Some("last_trade_price") {
                                if let (Some(token), Some(p)) = (jstr(&ev["asset_id"]), jnum(&ev["price"])) {
                                    let _ = tx.send(EngineEvent::LastTrade {
                                        condition_id: cfg.condition_id.clone(),
                                        token,
                                        price: p,
                                    }).await;
                                }
                            }
                        }
                    }
                    Message::Ping(p) => { ws.send(Message::Pong(p)).await?; }
                    Message::Close(_) => return Err(anyhow!("ws closed by server")),
                    _ => {}
                }
            }
        }
    }
}

fn apply_event(
    ev: &Value,
    books: &mut std::collections::HashMap<String, TokenBook>,
    touched: &mut Vec<String>,
) {
    match ev["event_type"].as_str().unwrap_or("") {
        "book" => {
            if let Some(token) = jstr(&ev["asset_id"]) {
                if let Some(tb) = books.get_mut(&token) {
                    tb.apply_snapshot(ev);
                    touched.push(token);
                }
            }
        }
        "price_change" => {
            let ts = jnum(&ev["timestamp"]);
            // Newer batched format: {"price_changes":[{asset_id, price, size, side}…]}
            if let Some(changes) = ev["price_changes"].as_array() {
                for ch in changes {
                    if let (Some(token), Some(p), Some(s), Some(side)) = (
                        jstr(&ch["asset_id"]),
                        jnum(&ch["price"]),
                        jnum(&ch["size"]),
                        ch["side"].as_str(),
                    ) {
                        if let Some(tb) = books.get_mut(&token) {
                            tb.apply_change(p, side, s, ts);
                            touched.push(token);
                        }
                    }
                }
            }
            // Older format: {"asset_id": "...", "changes":[{price, side, size}…]}
            if let (Some(token), Some(changes)) = (jstr(&ev["asset_id"]), ev["changes"].as_array())
            {
                for ch in changes {
                    if let (Some(p), Some(s), Some(side)) =
                        (jnum(&ch["price"]), jnum(&ch["size"]), ch["side"].as_str())
                    {
                        if let Some(tb) = books.get_mut(&token) {
                            tb.apply_change(p, side, s, ts);
                            touched.push(token.clone());
                        }
                    }
                }
            }
        }
        "tick_size_change" => {
            if let (Some(token), Some(t)) = (jstr(&ev["asset_id"]), jnum(&ev["new_tick_size"])) {
                if let Some(tb) = books.get_mut(&token) {
                    tb.tick = t;
                    touched.push(token);
                }
            }
        }
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn snapshot_and_changes() {
        let mut books = std::collections::HashMap::new();
        books.insert("tok1".to_string(), TokenBook::new(0.001));
        let mut touched = Vec::new();

        let snap: Value = serde_json::from_str(
            r#"{"event_type":"book","asset_id":"tok1",
                "bids":[{"price":"0.45","size":"100"},{"price":"0.44","size":"50"}],
                "asks":[{"price":"0.47","size":"80"}],
                "timestamp":"1700000000000"}"#,
        )
        .unwrap();
        apply_event(&snap, &mut books, &mut touched);
        let top = books["tok1"].to_top();
        assert_eq!(top.best_bid().unwrap().price, 0.45);
        assert_eq!(top.best_ask().unwrap().price, 0.47);

        // old-style change: lift the ask, add a bid
        let ch: Value = serde_json::from_str(
            r#"{"event_type":"price_change","asset_id":"tok1",
                "changes":[{"price":"0.47","side":"SELL","size":"0"},
                           {"price":"0.46","side":"BUY","size":"25"}],
                "timestamp":"1700000000500"}"#,
        )
        .unwrap();
        apply_event(&ch, &mut books, &mut touched);
        let top = books["tok1"].to_top();
        assert_eq!(top.best_bid().unwrap().price, 0.46);
        assert!(top.best_ask().is_none());

        // new-style batched change
        let ch2: Value = serde_json::from_str(
            r#"{"event_type":"price_change",
                "price_changes":[{"asset_id":"tok1","price":"0.48","side":"SELL","size":"10"}]}"#,
        )
        .unwrap();
        apply_event(&ch2, &mut books, &mut touched);
        let top = books["tok1"].to_top();
        assert_eq!(top.best_ask().unwrap().price, 0.48);
        assert_eq!(top.best_ask().unwrap().size, 10.0);
    }

    #[test]
    fn rest_book_parses_and_sorts() {
        let v: Value = serde_json::from_str(
            r#"{"bids":[{"price":"0.44","size":"5"},{"price":"0.45","size":"7"}],
                "asks":[{"price":"0.50","size":"3"},{"price":"0.48","size":"9"}],
                "timestamp":"1700000000000","tick_size":"0.001"}"#,
        )
        .unwrap();
        let top = parse_rest_book(&v, 0.01);
        assert_eq!(top.best_bid().unwrap().price, 0.45);
        assert_eq!(top.best_ask().unwrap().price, 0.48);
        assert!((top.tick - 0.001).abs() < 1e-9);
    }
}
