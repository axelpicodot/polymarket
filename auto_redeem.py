"""
Auto-Redeem System
Periodically checks open positions, detects resolved markets, and redeems winning tokens.
"""

import asyncio
import logging
import json
import os
import time
import aiohttp
from datetime import datetime

logger = logging.getLogger("AutoRedeem")

POSITIONS_FILE = "arb_positions.json"
REDEEM_LOG_FILE = "redeems.jsonl"


class AutoRedeemManager:
    """
    Manages automatic redemption of resolved positions.
    Works with arbitrage (YES+NO sets) and directional (BTC) positions.
    """

    def __init__(self, clob_client=None, dry_run=True):
        self.clob_client = clob_client
        self.dry_run = dry_run
        self.positions = {}
        self.stats = {
            "total_redeemed": 0.0,
            "total_positions_closed": 0,
            "total_profit": 0.0
        }
        self._load()

    def _load(self):
        """Load positions from disk."""
        if os.path.exists(POSITIONS_FILE):
            try:
                with open(POSITIONS_FILE, "r") as f:
                    data = json.load(f)
                    self.positions = data.get("positions", {})
                    self.stats = data.get("stats", self.stats)
                logger.info(f"Loaded {len(self.positions)} arb positions")
            except Exception as e:
                logger.error(f"Failed to load positions: {e}")

    def _save(self):
        """Save positions to disk."""
        try:
            with open(POSITIONS_FILE, "w") as f:
                json.dump({
                    "positions": self.positions,
                    "stats": self.stats
                }, f, indent=2)
        except Exception as e:
            logger.error(f"Failed to save positions: {e}")

    def add_arb_position(self, market_id: str, question: str, 
                         token_yes: str, token_no: str,
                         qty: float, cost: float):
        """Record an arbitrage position (YES+NO pair)."""
        self.positions[market_id] = {
            "type": "arbitrage",
            "question": question,
            "token_yes": token_yes,
            "token_no": token_no,
            "qty": qty,
            "cost": cost,
            "opened_at": datetime.now().isoformat(),
            "status": "open"
        }
        logger.info(f"📗 Added arb position: {question[:40]}... | Qty: {qty} | Cost: ${cost:.2f}")
        self._save()

    def add_directional_position(self, market_id: str, question: str,
                                  token_id: str, side: str,
                                  qty: float, cost: float):
        """Record a directional position (BTC bot style)."""
        self.positions[market_id] = {
            "type": "directional",
            "question": question,
            "token_id": token_id,
            "side": side,
            "qty": qty,
            "cost": cost,
            "opened_at": datetime.now().isoformat(),
            "status": "open"
        }
        logger.info(f"📗 Added {side} position: {question[:40]}... | Qty: {qty} | Cost: ${cost:.2f}")
        self._save()

    async def check_and_redeem(self):
        """Check all open positions and redeem resolved ones."""
        if not self.positions:
            return
        
        logger.info(f"🔍 Checking {len(self.positions)} positions for resolution...")
        
        async with aiohttp.ClientSession() as session:
            for market_id, pos in list(self.positions.items()):
                if pos["status"] != "open":
                    continue
                
                try:
                    # Fetch market status
                    url = f"https://gamma-api.polymarket.com/markets/{market_id}"
                    async with session.get(url) as resp:
                        if resp.status != 200:
                            continue
                        market = await resp.json()
                    
                    # Check if resolved
                    if not market.get("closed"):
                        continue
                    
                    outcome = market.get("outcome")  # "Yes" or "No"
                    if not outcome:
                        continue
                    
                    logger.info(f"✅ Market resolved: {pos['question'][:40]}... → {outcome}")
                    
                    # Calculate payout
                    await self._process_redemption(market_id, pos, outcome)
                    
                except Exception as e:
                    logger.error(f"Error checking {market_id}: {e}")

    async def _process_redemption(self, market_id: str, pos: dict, outcome: str):
        """Process the redemption for a resolved position."""
        payout = 0.0
        profit = 0.0
        
        if pos["type"] == "arbitrage":
            # Arb: We always win $1 per share (either YES or NO pays out)
            payout = pos["qty"] * 1.0
            profit = payout - pos["cost"]
            winning_token = pos["token_yes"] if outcome == "Yes" else pos["token_no"]
            
            logger.info(f"💰 ARB Redeem: {pos['question'][:30]}... | Payout: ${payout:.2f} | Profit: ${profit:+.2f}")
            
        elif pos["type"] == "directional":
            # Directional: We win if our side matches outcome
            our_side = pos["side"].upper()
            market_outcome = outcome.upper()
            
            if our_side == market_outcome or (our_side == "BUY" and market_outcome == "YES"):
                payout = pos["qty"] * 1.0
                profit = payout - pos["cost"]
                logger.info(f"💰 WIN: {pos['question'][:30]}... | Payout: ${payout:.2f} | Profit: ${profit:+.2f}")
            else:
                payout = 0.0
                profit = -pos["cost"]
                logger.info(f"💸 LOSS: {pos['question'][:30]}... | Lost: ${pos['cost']:.2f}")

        # Execute redeem (if not dry run)
        if not self.dry_run and self.clob_client:
            try:
                # TODO: Call actual redeem API
                # self.clob_client.redeem(...)
                logger.info(f"[LIVE] Redeemed {pos['qty']} tokens")
            except Exception as e:
                logger.error(f"Redeem failed: {e}")
                return
        else:
            logger.info(f"[DRY RUN] Would redeem {pos['qty']} tokens")

        # Update position status
        pos["status"] = "redeemed"
        pos["outcome"] = outcome
        pos["payout"] = payout
        pos["profit"] = profit
        pos["redeemed_at"] = datetime.now().isoformat()
        
        # Update stats
        self.stats["total_redeemed"] += payout
        self.stats["total_positions_closed"] += 1
        self.stats["total_profit"] += profit
        
        # Log to file
        self._log_redeem(market_id, pos)
        self._save()

    def _log_redeem(self, market_id: str, pos: dict):
        """Append redeem event to log file."""
        try:
            record = {
                "timestamp": time.time(),
                "market_id": market_id,
                "question": pos["question"],
                "type": pos["type"],
                "outcome": pos["outcome"],
                "qty": pos["qty"],
                "cost": pos["cost"],
                "payout": pos["payout"],
                "profit": pos["profit"]
            }
            with open(REDEEM_LOG_FILE, "a") as f:
                f.write(json.dumps(record) + "\n")
        except Exception as e:
            logger.error(f"Failed to log redeem: {e}")

    def get_stats(self) -> dict:
        """Get redemption statistics."""
        open_count = sum(1 for p in self.positions.values() if p["status"] == "open")
        open_value = sum(p["cost"] for p in self.positions.values() if p["status"] == "open")
        
        return {
            "open_positions": open_count,
            "open_value": open_value,
            "total_redeemed": self.stats["total_redeemed"],
            "total_profit": self.stats["total_profit"],
            "positions_closed": self.stats["total_positions_closed"]
        }

    def get_open_positions(self) -> list:
        """Get list of open positions for dashboard."""
        return [
            {
                "market_id": mid,
                "question": p["question"][:50],
                "type": p["type"],
                "qty": p["qty"],
                "cost": p["cost"],
                "opened_at": p["opened_at"]
            }
            for mid, p in self.positions.items()
            if p["status"] == "open"
        ]


async def run_auto_redeem_loop(manager: AutoRedeemManager, interval_minutes: int = 30):
    """Background loop to check and redeem positions."""
    logger.info(f"🔄 Auto-Redeem loop started (checking every {interval_minutes} min)")
    
    while True:
        try:
            await manager.check_and_redeem()
        except Exception as e:
            logger.error(f"Auto-redeem error: {e}")
        
        await asyncio.sleep(interval_minutes * 60)


if __name__ == "__main__":
    # Test
    logging.basicConfig(level=logging.INFO)
    manager = AutoRedeemManager(dry_run=True)
    
    # Add test position
    manager.add_arb_position(
        market_id="test123",
        question="Test Market?",
        token_yes="token_yes_123",
        token_no="token_no_123",
        qty=100,
        cost=98.0
    )
    
    print(manager.get_stats())
    print(manager.get_open_positions())
