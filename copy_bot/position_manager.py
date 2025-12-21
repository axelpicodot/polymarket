import json
import os
import logging
from typing import Optional, Dict, Any, Tuple
from datetime import datetime

logger = logging.getLogger("PositionManager")

POSITIONS_FILE = "positions.json"
STATS_FILE = "copy_stats.json"


class PositionManager:
    """
    Tracks open positions and portfolio stats for copy trading.
    Persists to JSON files for durability across restarts.
    """

    def __init__(self, filepath: str = POSITIONS_FILE, initial_bankroll: float = 1000.0):
        self.filepath = filepath
        self.positions: Dict[str, Dict[str, Any]] = {}
        self.stats = {
            "initial_bankroll": initial_bankroll,
            "total_invested": 0.0,
            "realized_pnl": 0.0,
            "total_trades": 0
        }
        self._load()

    def _load(self):
        """Load positions and stats from disk."""
        if os.path.exists(self.filepath):
            try:
                with open(self.filepath, "r") as f:
                    self.positions = json.load(f)
                logger.info(f"Loaded {len(self.positions)} positions from {self.filepath}")
            except Exception as e:
                logger.error(f"Failed to load positions: {e}")
                self.positions = {}
        
        if os.path.exists(STATS_FILE):
            try:
                with open(STATS_FILE, "r") as f:
                    self.stats.update(json.load(f))
            except Exception as e:
                logger.error(f"Failed to load stats: {e}")

    def _save(self):
        """Persist positions and stats to disk."""
        try:
            with open(self.filepath, "w") as f:
                json.dump(self.positions, f, indent=2)
            with open(STATS_FILE, "w") as f:
                json.dump(self.stats, f, indent=2)
        except Exception as e:
            logger.error(f"Failed to save: {e}")

    def open_position(
        self,
        token_id: str,
        qty: float,
        price: float,
        cost_usd: float,
        trader: str,
        question: str = "Unknown"
    ):
        """
        Open or add to an existing position.
        Tracks cost basis for PNL calculation.
        """
        if token_id in self.positions:
            existing = self.positions[token_id]
            old_qty = existing["qty"]
            old_cost = existing["cost_usd"]
            
            existing["qty"] = old_qty + qty
            existing["cost_usd"] = old_cost + cost_usd
            existing["avg_price"] = existing["cost_usd"] / existing["qty"] if existing["qty"] > 0 else price
            existing["updated_at"] = datetime.now().isoformat()
            logger.info(f"📈 Added to position: {question[:30]}... | +{qty:.2f} @ ${price:.2f} | Total: ${existing['cost_usd']:.2f}")
        else:
            self.positions[token_id] = {
                "qty": qty,
                "avg_price": price,
                "cost_usd": cost_usd,
                "trader": trader,
                "question": question,
                "opened_at": datetime.now().isoformat(),
                "updated_at": datetime.now().isoformat()
            }
            logger.info(f"📗 Opened position: {question[:30]}... | {qty:.2f} @ ${price:.2f} | Cost: ${cost_usd:.2f}")
        
        self.stats["total_invested"] += cost_usd
        self.stats["total_trades"] += 1
        self._save()

    def close_position(self, token_id: str, qty: float, sell_price: float) -> Tuple[bool, float]:
        """
        Reduce or fully close a position.
        Returns (success, realized_pnl).
        """
        if token_id not in self.positions:
            logger.warning(f"Cannot close: No position for {token_id}")
            return False, 0.0
        
        existing = self.positions[token_id]
        question = existing.get("question", "Unknown")
        avg_price = existing["avg_price"]
        
        # Calculate PNL for this sale
        close_qty = min(qty, existing["qty"])
        cost_basis = close_qty * avg_price
        proceeds = close_qty * sell_price
        realized_pnl = proceeds - cost_basis
        
        if qty >= existing["qty"]:
            # Full Close
            del self.positions[token_id]
            logger.info(f"📕 Closed position: {question[:30]}... | PNL: ${realized_pnl:+.2f}")
        else:
            # Partial Close
            ratio = close_qty / existing["qty"]
            existing["qty"] -= close_qty
            existing["cost_usd"] -= cost_basis
            existing["updated_at"] = datetime.now().isoformat()
            logger.info(f"📉 Reduced position: {question[:30]}... | -{close_qty:.2f} | PNL: ${realized_pnl:+.2f}")
        
        self.stats["realized_pnl"] += realized_pnl
        self.stats["total_trades"] += 1
        self._save()
        return True, realized_pnl

    def get_position(self, token_id: str) -> Optional[Dict[str, Any]]:
        """Get position details for a token, or None if not held."""
        return self.positions.get(token_id)

    def get_all_positions(self) -> Dict[str, Dict[str, Any]]:
        """Get all open positions."""
        return self.positions.copy()

    def has_position(self, token_id: str) -> bool:
        """Check if we have any holdings for this token."""
        return token_id in self.positions and self.positions[token_id]["qty"] > 0

    def get_stats(self) -> Dict[str, Any]:
        """
        Get portfolio statistics.
        Returns: initial_bankroll, total_invested, realized_pnl, unrealized_pnl (needs market prices), total_trades
        """
        total_cost = sum(p["cost_usd"] for p in self.positions.values())
        available_cash = self.stats["initial_bankroll"] - total_cost + self.stats["realized_pnl"]
        
        return {
            "initial_bankroll": self.stats["initial_bankroll"],
            "available_cash": available_cash,
            "total_invested": total_cost,
            "realized_pnl": self.stats["realized_pnl"],
            "total_trades": self.stats["total_trades"],
            "open_positions": len(self.positions)
        }
