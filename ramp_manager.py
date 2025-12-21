import time
import logging

logger = logging.getLogger("RampManager")

class RampManager:
    def __init__(self):
        # Configuration: Budget, Min Duration (s), Min Trades count
        self.levels = [
            {'budget': 2.0, 'min_duration': 3600, 'min_trades': 10}, # Level 1: Canary ($2) - Run for 1h
            {'budget': 5.0, 'min_duration': 3600, 'min_trades': 10}, # Level 2: Small ($5)  - Run for 1h
            {'budget': 20.0, 'min_duration': 0, 'min_trades': 0}     # Level 3: Full ($20)
        ]
        self.current_level_idx = 0
        self.level_start_time = time.time()
        self.trades_in_level = 0
        self.unwinds_in_level = 0
        
    def get_current_budget(self):
        return self.levels[self.current_level_idx]['budget']
        
    def record_batch(self, success, unwound=False):
        if unwound:
            self.unwinds_in_level += 1
            # If we are in Canary (L1) or Small (L2), an unwind is a bad sign. 
            # Reset the timer to force more testing at this low level.
            if self.current_level_idx < len(self.levels) - 1:
                 logger.warning(f"⚠️ Unwind in Ramp Level {self.current_level_idx}! Resetting PROMOTION timer.")
                 self.level_start_time = time.time() 
            return

        if success:
            self.trades_in_level += 1
            self._check_promotion()
            
    def _check_promotion(self):
        if self.current_level_idx >= len(self.levels) - 1:
            return # Max level reached

        cfg = self.levels[self.current_level_idx]
        elapsed = time.time() - self.level_start_time
        
        if elapsed >= cfg['min_duration'] and self.trades_in_level >= cfg['min_trades']:
            # Promote
            self.current_level_idx += 1
            self.level_start_time = time.time()
            self.trades_in_level = 0
            self.unwinds_in_level = 0
            new_budget = self.get_current_budget()
            logger.info(f"🚀 PROMOTION! Ramp Level {self.current_level_idx} Activated. Budget: ${new_budget}")
            logger.info(f"Next Goal: Run for {self.levels[self.current_level_idx]['min_duration']}s")
