mod clob;
mod config;
mod engine;
mod exec_live;
mod feeds;
mod gamma;
mod net;
mod paper;
mod pnl;
mod signer;
mod types;
mod util;

use anyhow::{bail, Context, Result};
use clap::{Parser, Subcommand};
use config::Config;
use engine::{Engine, ExecBackend};
use serde_json::json;
use tokio::sync::{mpsc, watch};

#[derive(Parser)]
#[command(
    name = "pm-latency-bot",
    about = "Latency-aware paper/live bot for Polymarket BTC 15m up/down markets"
)]
struct Cli {
    /// Path to the TOML config file.
    #[arg(short, long, default_value = "config.toml", global = true)]
    config: String,
    #[command(subcommand)]
    cmd: Cmd,
}

#[derive(Subcommand)]
enum Cmd {
    /// Run the bot (paper by default; --live + mode="live" + POLY_PRIVATE_KEY for real orders).
    Run {
        /// Explicit opt-in for live trading (in addition to mode="live" in config).
        #[arg(long)]
        live: bool,
    },
    /// Show the currently discovered market and its live order books.
    Markets,
    /// Summarize the JSONL ledger into PnL statistics.
    Report {
        /// Override the ledger path from the config.
        #[arg(long)]
        ledger: Option<String>,
    },
    /// Derive (or create) CLOB API credentials for POLY_PRIVATE_KEY.
    Auth,
    /// Print EIP-712 digests/signatures for cross-checking against py-clob-client.
    DebugSign {
        #[arg(long)]
        salt: u64,
        #[arg(long)]
        token_id: String,
        #[arg(long)]
        maker: String,
        #[arg(long)]
        maker_amount: u64,
        #[arg(long)]
        taker_amount: u64,
        #[arg(long, default_value_t = 0)]
        fee_bps: u64,
        #[arg(long, default_value = "BUY")]
        side: String,
        #[arg(long, default_value_t = 1)]
        sig_type: u8,
        #[arg(long, default_value_t = false)]
        neg_risk: bool,
        #[arg(long, default_value_t = 0)]
        expiration: u64,
        #[arg(long, default_value_t = 0)]
        nonce: u64,
        /// Also emit the ClobAuth (L1) digest/signature for this timestamp.
        #[arg(long)]
        auth_timestamp: Option<u64>,
    },
}

fn init_tracing() {
    use tracing_subscriber::EnvFilter;
    let filter = EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info"));
    tracing_subscriber::fmt()
        .with_env_filter(filter)
        .with_target(false)
        .compact()
        .init();
}

fn load_wallet() -> Result<signer::Wallet> {
    let pk = std::env::var("POLY_PRIVATE_KEY")
        .context("POLY_PRIVATE_KEY not set (put it in .env or the environment)")?;
    signer::Wallet::from_hex(&pk)
}

#[tokio::main]
async fn main() -> Result<()> {
    net::init_crypto();
    dotenvy::dotenv().ok();
    init_tracing();
    let cli = Cli::parse();
    let cfg = Config::load(&cli.config)?;

    match cli.cmd {
        Cmd::Run { live } => run_bot(cfg, live).await,
        Cmd::Markets => show_markets(cfg).await,
        Cmd::Report { ledger } => {
            let path = ledger.unwrap_or_else(|| cfg.data.ledger_path.clone());
            println!("{}", pnl::report(&path)?);
            Ok(())
        }
        Cmd::Auth => {
            let wallet = load_wallet()?;
            let client = net::http_client(15)?;
            let creds =
                clob::derive_or_create_api_key(&client, &cfg.endpoints.clob, &wallet).await?;
            println!("address:    {}", wallet.address_checksummed());
            println!("api key:    {}", creds.key);
            println!("passphrase: {}", creds.passphrase);
            println!("secret:     (kept out of the terminal; derived on demand at startup)");
            Ok(())
        }
        Cmd::DebugSign {
            salt,
            token_id,
            maker,
            maker_amount,
            taker_amount,
            fee_bps,
            side,
            sig_type,
            neg_risk,
            expiration,
            nonce,
            auth_timestamp,
        } => {
            let wallet = load_wallet()?;
            let side_u8 = match side.to_uppercase().as_str() {
                "BUY" => 0u8,
                "SELL" => 1u8,
                other => bail!("side must be BUY or SELL, got {other}"),
            };
            let fields = signer::OrderFields {
                salt,
                maker: maker.clone(),
                signer: wallet.address_checksummed(),
                taker: exec_live::ZERO_ADDRESS.into(),
                token_id,
                maker_amount,
                taker_amount,
                expiration,
                nonce,
                fee_rate_bps: fee_bps,
                side: side_u8,
                signature_type: sig_type,
            };
            let digest = signer::order_digest(&fields, neg_risk)?;
            let sig = wallet.sign_digest(&digest)?;
            let mut out = json!({
                "address": wallet.address_checksummed(),
                "order_digest": format!("0x{}", hex::encode(digest)),
                "order_signature": format!("0x{}", hex::encode(sig)),
            });
            if let Some(ts) = auth_timestamp {
                let d = signer::clob_auth_digest(&wallet.address_checksummed(), ts, 0)?;
                let s = wallet.sign_digest(&d)?;
                out["clob_auth_digest"] = json!(format!("0x{}", hex::encode(d)));
                out["clob_auth_signature"] = json!(format!("0x{}", hex::encode(s)));
            }
            println!("{out}");
            Ok(())
        }
    }
}

async fn show_markets(cfg: Config) -> Result<()> {
    let client = net::http_client(15)?;
    let Some(info) = gamma::find_active(&client, &cfg).await? else {
        println!("No active {} market found.", cfg.market.slug_prefix);
        return Ok(());
    };
    println!("slug:       {}", info.slug);
    println!("question:   {}", info.question);
    println!("condition:  {}", info.condition_id);
    println!(
        "window:     start {} / end {} (ttl {:.0}s)",
        info.window_start_ms,
        info.end_ms,
        info.ttl_s(util::now_ms())
    );
    println!(
        "params:     tick {} | min {} sh | taker fee {} bps | neg_risk {} | accepting {}",
        info.tick, info.min_order_size, info.taker_fee_bps, info.neg_risk, info.accepting
    );
    for (name, token) in [("UP", &info.up_token), ("DOWN", &info.down_token)] {
        match clob::rest_book(&client, &cfg.endpoints.clob, token, info.tick).await {
            Ok(book) => {
                let fmt = |l: Option<types::Level>| {
                    l.map(|l| format!("{:.3} x {:.1}", l.price, l.size))
                        .unwrap_or_else(|| "-".into())
                };
                println!(
                    "{name:>5}:  bid {}  |  ask {}  (spread {})",
                    fmt(book.best_bid()),
                    fmt(book.best_ask()),
                    book.spread().map(|s| format!("{s:.3}")).unwrap_or_else(|| "-".into())
                );
            }
            Err(e) => println!("{name:>5}:  book error: {e}"),
        }
    }
    Ok(())
}

async fn run_bot(cfg: Config, live_flag: bool) -> Result<()> {
    let live = cfg.is_live() || live_flag;
    if live && !(cfg.is_live() && live_flag) {
        bail!(
            "live trading requires BOTH mode=\"live\" in the config AND the --live flag \
             (double opt-in). Current: mode=\"{}\", --live={}",
            cfg.mode,
            live_flag
        );
    }

    let http = net::http_client(15)?;
    let ledger = pnl::Ledger::new(&cfg.data.ledger_path)?;

    let exec = if live {
        let wallet = load_wallet()?;
        let funder = std::env::var("POLY_FUNDER_ADDRESS")
            .ok()
            .filter(|s| !s.is_empty())
            .or_else(|| cfg.live.funder_address.clone());
        tracing::warn!("LIVE MODE — real orders will be posted. Signer: {}", wallet.address_checksummed());
        let backend = exec_live::LiveExec::new(
            &cfg.endpoints.clob,
            wallet,
            funder,
            cfg.live.signature_type,
            cfg.live.cross_ticks,
            cfg.live.max_order_usdc,
        )
        .await?;
        backend.warm().await;
        ExecBackend::Live(backend)
    } else {
        tracing::info!(
            "PAPER MODE — real market data, simulated fills (latency {} ms), bankroll {} USDC",
            cfg.paper.sim_latency_ms,
            cfg.paper.bankroll
        );
        ExecBackend::Paper(paper::PaperExec::new(
            cfg.paper.sim_latency_ms,
            cfg.paper.all_or_nothing,
        ))
    };

    let (spot_tx, spot_rx) = watch::channel(types::Spot::default());
    let (ev_tx, ev_rx) = mpsc::channel::<types::EngineEvent>(4096);
    let (shutdown_tx, shutdown_rx) = watch::channel(false);

    let feed_cfg = cfg.clone();
    let feed_task = tokio::spawn(feeds::run_spot_feed(feed_cfg, spot_tx));

    tokio::spawn(async move {
        if tokio::signal::ctrl_c().await.is_ok() {
            let _ = shutdown_tx.send(true);
        }
    });

    let engine = Engine::new(cfg, http, exec, ledger, ev_tx);
    let result = engine.run(spot_rx, ev_rx, shutdown_rx).await;
    feed_task.abort();
    result
}
