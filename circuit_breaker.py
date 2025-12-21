import time
import logging

logger = logging.getLogger("CircuitBreaker")

class CircuitBreaker:
    def __init__(self):
        # Configuration
        self.MAX_UNWINDS_PER_MARKET_5M = 3
        self.MAX_UNWIND_COST_USER_DAILY = 5.0 # Stop if we lose $5 in unwind slippage
        self.MAX_DAILY_UNWIND_DRAG_BPS = 50 # 50bps (0.5%) of volume allowed in unwind cost
        self.MAX_DAILY_LOSS = 10.0
        
        # State
        self.unwind_history = {} # market_id -> [timestamps]
        self.daily_unwind_cost = 0.0
        self.daily_volume = 0.0 # Total Notional Traded
        self.daily_net_loss = 0.0
        self.market_pauses = {} # market_id -> resume_timestamp
        self.global_pause = False
        
    def check_market(self, market_id):
        """
        Returns True if market is safe to trade, False if paused.
        """
        if self.global_pause: return False
        
        # Check Pause
        if market_id in self.market_pauses:
            if time.time() < self.market_pauses[market_id]:
                return False
            else:
                del self.market_pauses[market_id] # Resume
                
        # Check Unwind Frequency
        self._clean_history(market_id)
        if len(self.unwind_history.get(market_id, [])) >= self.MAX_UNWINDS_PER_MARKET_5M:
            self.pause_market(market_id, 900) # 15 min pause
            return False
            
        return True

    def record_volume(self, notional):
        self.daily_volume += notional

    def record_unwind(self, market_id, cost_impact):
        """
        Call this when an unwind happens.
        """
        now = time.time()
        if market_id not in self.unwind_history: 
            self.unwind_history[market_id] = []
        self.unwind_history[market_id].append(now)
        
        self.daily_unwind_cost += cost_impact
        
        # Check BPS Limit (only if significant volume, e.g. > $100)
        if self.daily_volume > 100:
            current_bps = (self.daily_unwind_cost / self.daily_volume) * 10000
            if current_bps > self.MAX_DAILY_UNWIND_DRAG_BPS:
                logger.critical(f"🛑 GLOBAL STOP: Unwind Drag {current_bps:.0f} bps exceeded limit")
                self.global_pause = True

        if self.daily_unwind_cost > self.MAX_UNWIND_COST_USER_DAILY:
            logger.critical(f"🛑 GLOBAL STOP: Max daily unwind cost exceeded (${self.daily_unwind_cost})")
            self.global_pause = True

    def pause_market(self, market_id, duration):
        logger.warning(f"⏸️ PAUSING Market {market_id} for {duration}s")
        self.market_pauses[market_id] = time.time() + duration

    def _clean_history(self, market_id):
        if market_id not in self.unwind_history: return
        cutoff = time.time() - 300 # 5 mins
        self.unwind_history[market_id] = [t for t in self.unwind_history[market_id] if t > cutoff]
