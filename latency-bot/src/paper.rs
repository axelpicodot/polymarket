//! Paper executor: real books, simulated fills.
//!
//! Orders rest for `sim_latency_ms` and are then matched against the book AS IT
//! STANDS AFTER the delay — if the market repriced during our simulated network
//! flight, we miss (or fill worse), which is exactly the adverse selection a
//! live taker faces. Note the paper fill is still optimistic in one way: it
//! assumes nobody else consumed the stale liquidity first.

use crate::types::{taker_fee_usdc, BookTop, ExecResult, Outcome, Side};
use crate::util::now_ms;
use std::collections::HashMap;

#[derive(Clone, Debug)]
pub struct PaperOrder {
    pub signal_id: u64,
    pub condition_id: String,
    pub token: String,
    pub outcome: Outcome,
    pub side: Side,
    pub limit: f64,
    pub size: f64,
    pub fee_bps: u32,
    pub submitted_ms: u64,
    pub due_ms: u64,
    /// Book age (ms) at signal time — the "staleness" we tried to exploit.
    pub book_age_ms: u64,
}

pub struct PaperExec {
    pub latency_ms: u64,
    pub all_or_nothing: bool,
    pending: Vec<PaperOrder>,
}

impl PaperExec {
    pub fn new(latency_ms: u64, all_or_nothing: bool) -> Self {
        PaperExec { latency_ms, all_or_nothing, pending: Vec::new() }
    }

    pub fn submit(&mut self, mut order: PaperOrder) {
        order.submitted_ms = now_ms();
        order.due_ms = order.submitted_ms + self.latency_ms;
        self.pending.push(order);
    }

    pub fn pending_for(&self, token: &str) -> bool {
        self.pending.iter().any(|o| o.token == token)
    }

    pub fn pending_cost(&self) -> f64 {
        self.pending
            .iter()
            .filter(|o| o.side == Side::Buy)
            .map(|o| o.limit * o.size)
            .sum()
    }

    /// Process due orders against current books. Returns (order, result) pairs;
    /// result.filled == 0 means the fill was missed (book moved away).
    pub fn poll(&mut self, books: &HashMap<String, BookTop>) -> Vec<(PaperOrder, ExecResult)> {
        let now = now_ms();
        let mut done = Vec::new();
        let mut keep = Vec::new();
        for order in self.pending.drain(..) {
            if order.due_ms > now {
                keep.push(order);
                continue;
            }
            let result = match books.get(&order.token) {
                None => ExecResult {
                    status: "expired-no-book".into(),
                    latency_ms: now - order.submitted_ms,
                    ..Default::default()
                },
                Some(book) => {
                    let (avg, filled) = match order.side {
                        Side::Buy => book.walk_buy(order.size, order.limit),
                        Side::Sell => book.walk_sell(order.size, order.limit),
                    };
                    let (avg, filled) = if self.all_or_nothing && filled + 1e-9 < order.size {
                        (0.0, 0.0)
                    } else {
                        (avg, filled)
                    };
                    let fee = taker_fee_usdc(order.fee_bps, avg, filled);
                    ExecResult {
                        filled,
                        avg_price: avg,
                        fee_usdc: fee,
                        order_id: None,
                        status: if filled > 0.0 { "matched".into() } else { "missed".into() },
                        latency_ms: now - order.submitted_ms,
                    }
                }
            };
            done.push((order, result));
        }
        self.pending = keep;
        done
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::Level;

    fn book(asks: &[(f64, f64)], bids: &[(f64, f64)]) -> BookTop {
        BookTop {
            bids: bids.iter().map(|(p, s)| Level { price: *p, size: *s }).collect(),
            asks: asks.iter().map(|(p, s)| Level { price: *p, size: *s }).collect(),
            tick: 0.001,
            exch_ts_ms: 0,
            recv_ms: now_ms(),
        }
    }

    #[test]
    fn fills_after_latency_against_current_book() {
        let mut px = PaperExec::new(0, false);
        px.submit(PaperOrder {
            signal_id: 1,
            condition_id: "c".into(),
            token: "tok".into(),
            outcome: Outcome::Up,
            side: Side::Buy,
            limit: 0.90,
            size: 10.0,
            fee_bps: 1000,
            submitted_ms: 0,
            due_ms: 0,
            book_age_ms: 0,
        });
        let mut books = HashMap::new();
        books.insert("tok".to_string(), book(&[(0.88, 100.0)], &[(0.86, 100.0)]));
        let fills = px.poll(&books);
        assert_eq!(fills.len(), 1);
        let (_, r) = &fills[0];
        assert!((r.filled - 10.0).abs() < 1e-9);
        assert!((r.avg_price - 0.88).abs() < 1e-9);
        // fee = 0.10 * min(0.88, 0.12) * 10 = 0.12
        assert!((r.fee_usdc - 0.12).abs() < 1e-9);
    }

    #[test]
    fn miss_when_book_moved_past_limit() {
        let mut px = PaperExec::new(0, false);
        px.submit(PaperOrder {
            signal_id: 2,
            condition_id: "c".into(),
            token: "tok".into(),
            outcome: Outcome::Up,
            side: Side::Buy,
            limit: 0.90,
            size: 10.0,
            fee_bps: 1000,
            submitted_ms: 0,
            due_ms: 0,
            book_age_ms: 0,
        });
        let mut books = HashMap::new();
        // market repriced above our limit during simulated latency
        books.insert("tok".to_string(), book(&[(0.93, 100.0)], &[(0.90, 100.0)]));
        let fills = px.poll(&books);
        assert_eq!(fills[0].1.filled, 0.0);
        assert_eq!(fills[0].1.status, "missed");
    }

    #[test]
    fn all_or_nothing_rejects_partials() {
        let mut px = PaperExec::new(0, true);
        px.submit(PaperOrder {
            signal_id: 3,
            condition_id: "c".into(),
            token: "tok".into(),
            outcome: Outcome::Down,
            side: Side::Buy,
            limit: 0.50,
            size: 100.0,
            fee_bps: 0,
            submitted_ms: 0,
            due_ms: 0,
            book_age_ms: 0,
        });
        let mut books = HashMap::new();
        books.insert("tok".to_string(), book(&[(0.49, 30.0)], &[]));
        let fills = px.poll(&books);
        assert_eq!(fills[0].1.filled, 0.0);
    }
}
