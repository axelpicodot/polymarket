import logging
import time
import json
import os
import aiohttp
from decimal import Decimal

logger = logging.getLogger("PositionManager")

class PositionManager:
    def __init__(self, user_address, dry_run=True):
        self.user_address = user_address
        self.dry_run = dry_run
        self.gamma_api = "https://data-api.polymarket.com/positions"
        self.relayer_api = "https://mrelayer.polymarket.com" # Generic placeholder
        self.pending_merges = 0
        
    async def get_holdings(self):
        """
        Fetches current user positions.
        """
        if not self.user_address: return []
        
        async with aiohttp.ClientSession() as session:
            try:
                params = {"user": self.user_address, "limit": 100}
                async with session.get(self.gamma_api, params=params) as resp:
                    if resp.status == 200:
                        return await resp.json()
            except Exception as e:
                logger.error(f"Error fetching holdings: {e}")
        return []

    async def scan_and_merge(self):
        """
        Identifies markets where we hold both YES and NO, and triggers merge.
        Returns list of merged markets.
        """
        positions = await self.get_holdings()
        if not positions: return []
        
        # Group by Market/Condition
        # Structure of position: { 'market': '0x...', 'asset_id': '...', 'size': '...' }
        market_map = {}
        for p in positions:
            m_id = p.get('market')
            if not m_id: continue
            
            if m_id not in market_map: 
                market_map[m_id] = {'YES': 0.0, 'NO': 0.0, 'title': p.get('title')}
            
            # Identify side? API returns 'outcome' or 'asset_id'. 
            # Assuming we can deduce or it's tagged.
            # For HFT, we often track this locally too.
            # Simplified: If we have > 0 of >= 2 assets in a binary market, we merge.
            # Let's assume binary for now.
            outcome_index = p.get('outcomeIndex') # 0 or 1 usually
            size = float(p.get('size', 0))
            
            if outcome_index == "0": market_map[m_id]['YES'] += size
            elif outcome_index == "1": market_map[m_id]['NO'] += size
            
        merged = []
        for m_id, bal in market_map.items():
            common_size = min(bal['YES'], bal['NO'])
            if common_size > 1.0: # Minimum 1 USDC worth usually
                logger.info(f"🔄 MERGEABLE SET FOUND: {bal['title']} (Size: {common_size:.2f})")
                if await self.execute_merge(m_id, common_size):
                    merged.append(m_id)
                    
        return merged

    async def execute_merge(self, condition_id, amount):
        if self.dry_run:
            logger.info(f"[DRY RUN] Would merge {amount} sets of {condition_id}")
            return True
        
        logger.info(f"Executing Merge for {condition_id}...")
        # TODO: Implement On-Chain Merge via Relayer
        return True

    async def merge_now(self, market_id):
        """
        Event-driven entry point. Called immediately after a trade.
        For now, since we don't track detailed inventory in memory perfectly,
        we do a quick specific API check or Blind Merge if we trust the fill.
        """
        # Backlog Guard
        if self.get_pending_count() > 5:
            logger.warning("🚨 Merge Backlog Full! Skipping Merge trigger.")
            return

        self.pending_merges += 1
        try:
            # Safety: Quick check of API for this market
            # Then execute
            await self.execute_merge(market_id, "MAX") # Logic to merge all
        finally:
            self.pending_merges = max(0, self.pending_merges - 1)

    def get_pending_count(self):
        return self.pending_merges

class KPIMonitor:
    def __init__(self):
        self.file = "kpi.json"
        self.stats = self.load()
        
    def load(self):
        if os.path.exists(self.file):
            try:
                with open(self.file, 'r') as f: return json.load(f)
            except: pass
        return {
            "opps_seen": 0,
            "batches_sent": 0,
            "batches_success": 0,
            "batches_failed": 0,
            "unwinds_triggered": 0,
            "sets_merged": 0,
            "unwind_cost": 0.0,
            "start_time": time.time()
        }
        
    def save(self):
        with open(self.file, 'w') as f: json.dump(self.stats, f)
        
    def record_opp(self):
        self.stats['opps_seen'] += 1
        self.save()
        
    def record_batch(self, success, unwound=False):
        self.stats['batches_sent'] += 1
        if success: self.stats['batches_success'] += 1
        else: self.stats['batches_failed'] += 1
        
        if unwound: self.stats['unwinds_triggered'] += 1
        self.save()

    def record_merge(self, count=1):
        self.stats['sets_merged'] += count
        self.save()

    def record_unwind_cost(self, cost):
        self.stats['unwind_cost'] += cost
        self.save()
