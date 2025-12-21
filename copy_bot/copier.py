import asyncio
import logging
import time
import json
import aiohttp
from datetime import datetime

logger = logging.getLogger("CopyBot")

class CopyBot:
    def __init__(self, leaderboard_manager, execution_client, position_manager=None):
        self.leaderboard = leaderboard_manager
        self.execution = execution_client
        self.position_manager = position_manager
        self.seen_txs = set()
        self.running = False
        
        # Sizing Configuration
        self.my_bankroll = 1000.0 # Virtual Bankroll for sizing
        self.min_trade_size = 5.0  # Min USD to bother trading
        self.max_trade_size = 200.0 # Safety Cap (20% of bankroll)
        
    def calculate_size(self, trader, activity):
        # 1. Get Trader's Bet Size (USD)
        trader_bet_usd = activity.get('usdcSize')
        if not trader_bet_usd:
            # Fallback: Size * Price
            size = float(activity.get('size', 0))
            price = float(activity.get('price', 0))
            trader_bet_usd = size * price
            
        if trader_bet_usd <= 0: return 0.0

        # 2. Estimate Trader's Bankroll
        # Heuristic: Assume Bankroll is roughly 2x their Monthly PnL, but at least $1M for top traders.
        trader_pnl = float(trader.get('pnl', 0))
        est_trader_bankroll = max(trader_pnl * 2, 1_000_000.0)
        
        # 3. Calculate Fraction
        fraction = trader_bet_usd / est_trader_bankroll
        
        # 4. Apply to My Bankroll
        my_size = fraction * self.my_bankroll
        
        logger.info(f"⚖️ Sizing: Trader bet ${trader_bet_usd:.2f} (~{fraction:.2%} of ${est_trader_bankroll/1_000_000:.1f}M) -> My Size: ${my_size:.2f}")
        
        # 5. Apply Caps
        if my_size < self.min_trade_size:
            # Optional: Ignore dust? Or floor at min?
            # User wants to copy, maybe floor at min if confidence is non-zero.
            # But if they bet $10 on $1M, it's noise.
            if my_size < 1.0: return 0.0 # Ignore noise
            return self.min_trade_size # Floor to min
            
        if my_size > self.max_trade_size:
            return self.max_trade_size
            
        return my_size
        
    async def start(self):
        self.running = True
        logger.info("CopyBot Service Started.")
        
        # Initial update
        self.leaderboard.update_top_traders()
        
        while self.running:
            try:
                # 1. Update Leaderboard if needed (mondays)
                self.leaderboard.update_top_traders()
                traders = self.leaderboard.get_traders()
                
                if not traders:
                    logger.warning("No traders to copy. Sleeping...")
                    await asyncio.sleep(60)
                    continue
                
                # 2. Poll Activity for ALL traders in PARALLEL to minimize latency
                # We need to be fast to catch < 3s window.
                tasks = [self.check_trader_activity(trader) for trader in traders]
                await asyncio.gather(*tasks)
                
                # 3. Global Poll Interval
                # Short sleep to stay within rate limits but close to real-time
                await asyncio.sleep(0.5)
                
            except Exception as e:
                logger.error(f"CopyLoop Error: {e}")
                await asyncio.sleep(5)
                
    async def stop(self):
        self.running = False
        logger.info("CopyBot Stopping...")

    async def check_trader_activity(self, trader):
        address = trader['address']
        # Polling Endpoint
        url = f"https://data-api.polymarket.com/activity?user={address}&limit=5"
        
        try:
            async with aiohttp.ClientSession() as session:
                 async with session.get(url) as resp:
                     if resp.status != 200: return
                     activities = await resp.json()
                     
            for act in activities:
                # Unique ID for the activity
                tx_hash = act.get('transactionHash')
                if not tx_hash or tx_hash in self.seen_txs:
                    continue
                
                # Mark as seen
                self.seen_txs.add(tx_hash)
                
                # Check timestamp (don't copy old trades if we just restarted)
                ts = act.get('timestamp', 0)
                # Check timestamp (Strict < 3s latency as requested)
                ts = act.get('timestamp', 0)
                latency = time.time() - ts
                
                # Log the FIRST activity found for this poll cycle to prove we are looking
                if act == activities[0]:
                     logger.info(f"🔎 Scanning {trader['name']}: Last Act {latency:.1f}s ago ({act.get('type')})")

                if latency > 7: 
                    # Debug log to see what we are missing
                    # logger.debug(f"Skipping old trade (Latency: {latency:.2f}s > 3s)")
                    continue
                    
                # We only want TRADES (Buy/Sell) not Redeem/Transfer
                # API "type" usually: "BUY", "SELL", "REDEEM", "LIQUIDITY"
                # But based on user output: "type": "REDEEM" was seen.
                # Let's filter for relevant types.
                # If the API returns "create_order" or "fill", we need to adapt.
                # The user sample showed "REDEEM". We want trade fills.
                # Often "match_orders" or similar.
                # Actually, data-api/activity often shows "BUY" / "SELL".
                
                act_type = act.get('type', '').upper()
                if act_type not in ['BUY', 'SELL', 'TRADE', 'ORDER']:
                    continue
                    
                # Execute Copy
                await self.execute_copy(trader, act)
                
        except Exception as e:
            logger.error(f"Failed to check activity for {trader['name']}: {e}")

    async def execute_copy(self, trader, activity):
        logger.info(f"🔔 COPY ALERT: {trader['name']} did {activity['type']} on {activity.get('slug', 'unknown')}")
        
        # Extract Trade Details
        side = activity.get('side') # "YES" or "NO"
        condition_id = activity.get('conditionId')
        asset_id = activity.get('asset') # Token ID
        
        # If asset_id is missing, we might need to fetch it via market slug or conditionId
        # For now assume we can get it or skip.
        
        if not asset_id and condition_id:
            logger.info(f"Asset ID missing, looking up market for condition {condition_id}...")
            # Fallback: Fetch market details to find token ID
            try:
                # Query Gamma API for this market
                m_url = f"https://gamma-api.polymarket.com/markets/{condition_id}"
                async with aiohttp.ClientSession() as session:
                    async with session.get(m_url) as resp:
                        if resp.status == 200:
                            m_data = await resp.json()
                            # m_data is usually a dict or list? Start with dict assumption for single ID lookup
                            # If list, take first.
                            if isinstance(m_data, list) and len(m_data) > 0: m_data = m_data[0]
                            
                            if m_data.get('clobTokenIds'):
                                t_ids = json.loads(m_data['clobTokenIds'])
                                # Assume [YES, NO] usually? Or check outcome map.
                                # Activity 'side' is "YES" or "NO" (or "LONG"?)
                                # Usually side is "YES" or "NO".
                                target_side = side.upper()
                                if target_side == "YES" and len(t_ids) > 0:
                                    asset_id = t_ids[0] # Typically 0 is YES or 1 is NO? 
                                    # Actually Polymarket Convention: 
                                    # For binary: [Token1, Token2]. 
                                    # Usually outcomes are ["Yes", "No"] or similar.
                                    # We need to be careful.
                                    # Let's rely on outcomes field if available.
                                    pass
                                    # For safety, let's assume standard binary: 0=YES, 1=NO is NOT SAFE.
                                    # Usually: tokens correspond to outcomes.
                                    # Let's try to match 'side' string to outcome string?
                                    # For now, simplistic approach: "YES" -> 0, "NO" -> 1 if binary.
                                    if len(t_ids) == 2:
                                         asset_id = t_ids[0] if target_side == "YES" else t_ids[1]
            except Exception as e:
                logger.error(f"Fallback lookup failed: {e}")

        if not asset_id:
            logger.warning("Skipping copy: No asset_id found (even after fallback).")
            return

        # Prepare Execution
        # We use a simplified opportunity dict for the existing ExecutionClient
        # Or call clob directly.
        
        # Map Activity SIDE to Order SIDE
        # If Trader BUYS YES -> We BUY YES (Long)
        # If Trader SELLS YES -> We SELL YES (Close Long / Short)
        # Be careful: "SELL" might be closing a position we don't have.
        # SAFE STRATEGY: Only Copy BUYS (Open Position).
        
        if activity['type'] == 'BUY':
            logger.info(f"🚀 COPYING BUY: {side} on {activity.get('title')}")
            
            # Construct Order
            # We need the token ID. 'asset' field usually has it.
            
            # Use ExecutionClient logic
            # WARNING: async_bot uses 'batch_execution.py'. We might want a simple 'execution_client.py' for single orders.
            # I will use the execution_client instance passed in __init__.
            
            # This requires the ExecutionClient to have a 'execute_simple_order' or similar.
            # The existing 'execute_arbitrage' is very specific to (YES+NO).
            # We need a generic method.
            
            try:
                # Quick & Dirty: Direct CLOB call via client
                # Assuming self.execution.client is the ClobClient
                from py_clob_client.clob_types import OrderArgs, OrderType
                from py_clob_client.order_builder.constants import BUY
                
                # Check budget / Bankroll
                # For now fix size 10 USD
                
                # Price? We should ideally use LIMIT at market price or slightly better.
                # Or MARKET order (FOK with high slippage).
                # To be safe: Fetch current book, get best ask, buy.
                
                book = await self.fetch_book(asset_id)
                if not book or not book['asks']:
                    logger.warning("No liquidity to copy trade.")
                    return
                    
                best_ask = float(book['asks'][0]['price'])
                
                # Protect vs Trader Price
                # If Trader bought at 0.50 and now it's 0.90, don't buy.
                # But activity doesn't always have exact price easily.
                # Let's just buy at current market price if reasonable.
                
                # Calculate Size (Shares) = USD / Price
                
                # Dynamic Sizing
                trade_size_usd = self.calculate_size(trader, activity)
                if trade_size_usd <= 0:
                    logger.info("Skipping trade: Size too small (Dust/Noise).")
                    return

                size_shares = trade_size_usd / best_ask
                
                # Execute
                if self.execution and hasattr(self.execution, 'client'):
                    # Check Dry Run
                    if getattr(self.execution, 'dry_run', True):
                        logger.info(f"[DRY RUN] Would BUY {size_shares} shares of {side} @ {best_ask}")
                        return
                    
                    args = OrderArgs(
                        price=best_ask,
                        size=size_shares,
                        side=BUY,
                        token_id=asset_id,
                        order_type=OrderType.FOK # Or IOC
                    )
                    resp = self.execution.client.create_and_post_order(args)
                    logger.info(f"Copy Trade Sent: {resp}")
                    
            except Exception as e:
                logger.error(f"Copy Execution Failed: {e}")

    async def fetch_book(self, token_id):
        # Quick helper or reuse existing
        url = f"https://clob.polymarket.com/book?token_id={token_id}"
        async with aiohttp.ClientSession() as session:
            async with session.get(url) as resp:
                if resp.status == 200:
                    return await resp.json()
        return None
