//! Live execution against the Polymarket CLOB: build, sign (EIP-712) and post
//! FOK taker orders with L2 (HMAC) authentication.

use crate::clob::{derive_or_create_api_key, l2_send, ApiCreds, L2Request};
use crate::signer::{order_digest, OrderFields, Wallet};
use crate::types::{taker_fee_usdc, ExecResult, MarketInfo, Side};
use crate::util::{jnum, jstr, now_ms, round_to_tick};
use anyhow::{bail, Result};
use serde_json::{json, Value};

pub const ZERO_ADDRESS: &str = "0x0000000000000000000000000000000000000000";

pub struct LiveExec {
    pub wallet: Wallet,
    pub creds: ApiCreds,
    pub funder: String,
    pub signature_type: u8,
    pub client: reqwest::Client,
    pub clob_base: String,
    pub cross_ticks: u32,
    pub max_order_usdc: f64,
}

impl LiveExec {
    pub async fn new(
        clob_base: &str,
        wallet: Wallet,
        funder: Option<String>,
        signature_type: u8,
        cross_ticks: u32,
        max_order_usdc: f64,
    ) -> Result<LiveExec> {
        let client = crate::net::http_client(6)?;
        let creds = derive_or_create_api_key(&client, clob_base, &wallet).await?;
        let funder = match funder {
            Some(f) if !f.trim().is_empty() => f,
            _ => {
                if signature_type != 0 {
                    bail!(
                        "signature_type {signature_type} requires a funder address \
                         (your Polymarket profile address). Set POLY_FUNDER_ADDRESS."
                    );
                }
                wallet.address_checksummed()
            }
        };
        Ok(LiveExec {
            wallet,
            creds,
            funder,
            signature_type,
            client,
            clob_base: clob_base.to_string(),
            cross_ticks,
            max_order_usdc,
        })
    }

    /// Keep an HTTP connection warm so the first real order doesn't pay the
    /// TCP+TLS setup cost.
    pub async fn warm(&self) {
        let url = format!("{}/ok", self.clob_base);
        let _ = self.client.get(&url).send().await;
    }

    /// Build + sign + POST a Fill-And-Kill (immediate-or-cancel) taker order:
    /// fills whatever crosses at the limit, cancels the rest — mirrors the
    /// paper executor's partial-fill behavior.
    pub async fn execute(
        &self,
        market: &MarketInfo,
        side: Side,
        token: &str,
        limit_price: f64,
        size_shares: f64,
    ) -> Result<ExecResult> {
        let t0 = now_ms();
        let tick = if market.tick > 0.0 { market.tick } else { 0.001 };
        // Cross a bit further than the walked price so the taker order doesn't
        // miss by a tick.
        let cross = self.cross_ticks as f64 * tick;
        let price = match side {
            Side::Buy => round_to_tick(limit_price + cross, tick),
            Side::Sell => round_to_tick(limit_price - cross, tick),
        };
        // Integer amounts, 6 decimals. size to 2dp, price to milli-units.
        let size_centi = (size_shares * 100.0).floor().max(0.0) as u64;
        let price_milli = (price * 1000.0).round() as u64;
        if size_centi == 0 || price_milli == 0 {
            bail!("degenerate order: size {size_shares} price {price}");
        }
        let shares_1e6 = size_centi * 10_000;
        let usdc_1e6 = size_centi * price_milli * 10;
        let notional = usdc_1e6 as f64 / 1e6;
        if side == Side::Buy && notional > self.max_order_usdc {
            bail!("order notional {notional:.2} exceeds live.max_order_usdc — refusing");
        }
        let (maker_amount, taker_amount) = match side {
            Side::Buy => (usdc_1e6, shares_1e6),
            Side::Sell => (shares_1e6, usdc_1e6),
        };

        let fields = OrderFields {
            salt: rand::random::<u64>() >> 1,
            maker: self.funder.clone(),
            signer: self.wallet.address_checksummed(),
            taker: ZERO_ADDRESS.into(),
            token_id: token.to_string(),
            maker_amount,
            taker_amount,
            expiration: 0,
            nonce: 0,
            fee_rate_bps: market.taker_fee_bps as u64,
            side: side.as_u8(),
            signature_type: self.signature_type,
        };
        let digest = order_digest(&fields, market.neg_risk)?;
        let sig = self.wallet.sign_digest(&digest)?;

        let body = json!({
            "order": {
                "salt": fields.salt,
                "maker": fields.maker,
                "signer": fields.signer,
                "taker": fields.taker,
                "tokenId": fields.token_id,
                "makerAmount": fields.maker_amount.to_string(),
                "takerAmount": fields.taker_amount.to_string(),
                "expiration": fields.expiration.to_string(),
                "nonce": fields.nonce.to_string(),
                "feeRateBps": fields.fee_rate_bps.to_string(),
                "side": side.as_str(),
                "signatureType": fields.signature_type,
                "signature": format!("0x{}", hex::encode(sig)),
            },
            "owner": self.creds.key,
            "orderType": "FAK",
        })
        .to_string();

        let (status, v) = l2_send(
            &self.client,
            &self.clob_base,
            &self.wallet,
            &self.creds,
            L2Request { method: "POST", path: "/order", body },
        )
        .await?;
        let latency = now_ms() - t0;

        let success = v["success"].as_bool().unwrap_or(false);
        let order_status = jstr(&v["status"]).unwrap_or_else(|| status.to_string());
        if !status.is_success() || !success {
            let err = jstr(&v["errorMsg"]).unwrap_or_else(|| v.to_string());
            tracing::warn!("live order rejected ({status}): {err}");
            return Ok(ExecResult {
                filled: 0.0,
                avg_price: 0.0,
                fee_usdc: 0.0,
                order_id: jstr(&v["orderID"]),
                status: format!("rejected: {err}"),
                latency_ms: latency,
            });
        }

        // FAK: response amounts tell us exactly what filled.
        let making = parse_amount(&v["makingAmount"]);
        let taking = parse_amount(&v["takingAmount"]);
        let (filled, avg) = match side {
            // buy: we make USDC, take shares
            Side::Buy => {
                let shares = taking;
                let cost = making;
                (shares, if shares > 0.0 { cost / shares } else { 0.0 })
            }
            // sell: we make shares, take USDC
            Side::Sell => {
                let shares = making;
                let proceeds = taking;
                (shares, if shares > 0.0 { proceeds / shares } else { 0.0 })
            }
        };
        let fee = taker_fee_usdc(market.taker_fee_bps, avg, filled);
        Ok(ExecResult {
            filled,
            avg_price: avg,
            fee_usdc: fee,
            order_id: jstr(&v["orderID"]),
            status: order_status,
            latency_ms: latency,
        })
    }

    pub async fn cancel_all(&self) {
        match l2_send(
            &self.client,
            &self.clob_base,
            &self.wallet,
            &self.creds,
            L2Request { method: "DELETE", path: "/cancel-all", body: String::new() },
        )
        .await
        {
            Ok((status, _)) => tracing::info!("cancel-all -> {status}"),
            Err(e) => tracing::warn!("cancel-all failed: {e}"),
        }
    }
}

fn parse_amount(v: &Value) -> f64 {
    // Amounts may come back as decimal strings ("12.5") or raw numbers.
    jnum(v).unwrap_or(0.0)
}

#[cfg(test)]
mod tests {
    #[test]
    fn integer_amounts_are_exact() {
        // 17.53 shares @ 0.487 → maker usdc = 1753 * 487 * 10 = 8_537_110 (== 8.53711 USDC)
        let size_centi = (17.53f64 * 100.0).floor() as u64;
        let price_milli = (0.487f64 * 1000.0).round() as u64;
        assert_eq!(size_centi, 1753);
        assert_eq!(price_milli, 487);
        assert_eq!(size_centi * 10_000, 17_530_000);
        assert_eq!(size_centi * price_milli * 10, 8_537_110);
    }
}
