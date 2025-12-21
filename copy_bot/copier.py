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
            # User request: "Take ALL trades"
            # Even if the proportional size is tiny (dust), we execute the Minimum Size ($5).
            # We only skip if the calculated size is literally 0 (which shouldn't happen if trader_bet > 0).
            return self.min_trade_size
            
        if my_size > self.max_trade_size:
            return self.max_trade_size
            
        return my_size
        
    async def start(self):
        self.running = True
        logger.info("CopyBot Service Started.")
        
        # Initial update
        self.leaderboard.update_top_traders()
        traders = self.leaderboard.get_traders()
        
        # Shared Session
        timeout = aiohttp.ClientTimeout(total=4) # Fail fast
        async with aiohttp.ClientSession(timeout=timeout) as self.session:
            # Spawn independent loops for each trader
            tasks = []
            for trader in traders:
                tasks.append(asyncio.create_task(self.poll_trader_safe(trader)))
            
            # Leaderboard Update Loop (Weekly)
            tasks.append(asyncio.create_task(self.leaderboard_loop()))
            
            logger.info(f"🚀 Spawned {len(traders)} independent polling tasks.")
            
            # Keep main task alive
            while self.running:
                await asyncio.sleep(1)
            
            # Cancel tasks on stop
            for t in tasks: t.cancel()

    async def poll_trader_safe(self, trader):
        """Independent loop for a single trader"""
        while self.running:
            try:
                await self.check_trader_activity(trader)
                # Maximize frequency: Short sleep based on strict requirement
                await asyncio.sleep(0.5) 
            except Exception as e:
                logger.error(f"Poll Error {trader['name']}: {e}")
                await asyncio.sleep(5)
    
    async def leaderboard_loop(self):
        while self.running:
            await asyncio.sleep(3600) # Check every hour
            try:
                # Logic to reload if monday... 
                # For now just keep alive.
                pass
            except: pass
            
    async def stop(self):
        self.running = False
        logger.info("CopyBot Stopping...")

    async def check_trader_activity(self, trader):
        address = trader['address']
        # Polling Endpoint
        url = f"https://data-api.polymarket.com/activity?user={address}&limit=5"
        
        try:
             async with self.session.get(url) as resp:
             if resp.status != 200: return
                 activities = await resp.json()
                     
             # Always log that we scanned this trader
             if activities:
                 first_act = activities[0]
                 ts = first_act.get('timestamp', 0)
                 latency = time.time() - ts
                 logger.info(f"🔎 Scanning {trader['name']}: Last Act {latency:.1f}s ago ({first_act.get('type')})")
             else:
                 logger.debug(f"🔎 Scanning {trader['name']}: No recent activity")
                 return
                     
             for act in activities:
                # Unique ID for the activity
                tx_hash = act.get('transactionHash')
                if not tx_hash or tx_hash in self.seen_txs:
                    continue
                
                # Mark as seen
                self.seen_txs.add(tx_hash)
                
                # Check timestamp (don't copy old trades if we just restarted)
                ts = act.get('timestamp', 0)
                latency = time.time() - ts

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
                async with self.session.get(m_url) as resp:
                    if resp.status == 200:
                        m_data = await resp.json()
                        # m_data is usually a dict or list? Start with dict assumption for single ID lookup
                        # If list, take first.
                        if isinstance(m_data, list) and len(m_data) > 0: m_data = m_data[0]
                        
                        if m_data.get('clobTokenIds'):
                            t_ids = json.loads(m_data['clobTokenIds'])
                            # Assume [YES, NO] usually? Or check outcome map.
                            target_side = side.upper()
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
        
        # Determine trade type
        act_type = activity.get('type', '').upper()
        act_side = activity.get('side', '').upper()
        
        is_buy = act_type == 'BUY' or (act_type in ['TRADE', 'ORDER'] and act_side == 'BUY')
        is_sell = act_type == 'SELL' or (act_type in ['TRADE', 'ORDER'] and act_side == 'SELL')
            
        if is_buy:
            await self._execute_buy(trader, activity, asset_id, side)
        elif is_sell:
            await self._execute_sell(trader, activity, asset_id, side)
        else:
            logger.debug(f"Ignoring activity type: {act_type}/{act_side}")

    async def _execute_buy(self, trader, activity, asset_id, side):
        """Execute a BUY copy trade."""
        logger.info(f"🚀 COPYING BUY: {side} on {activity.get('title')}")
        
        try:
            from py_clob_client.clob_types import OrderArgs, OrderType
            from py_clob_client.order_builder.constants import BUY
            
            book = await self.fetch_book(asset_id)
            if not book or not book['asks']:
                logger.warning("No liquidity to copy trade.")
                return
                
            best_ask = float(book['asks'][0]['price'])
            
            # Dynamic Sizing
            trade_size_usd = self.calculate_size(trader, activity)
            if trade_size_usd <= 0:
                logger.info("Skipping trade: Size too small.")
                return

            size_shares = trade_size_usd / best_ask
            
            # Record Trade for Dashboard
            try:
                is_dry_run = getattr(self.execution, 'dry_run', True) if self.execution else True
                display_side = f"[DRY] {side}" if is_dry_run else side
                trade_record = {
                    "timestamp": time.time(),
                    "trader": trader['name'],
                    "question": activity.get('title', 'Unknown'),
                    "side": display_side,
                    "price": best_ask,
                    "size_usd": trade_size_usd,
                    "tx": activity.get('transactionHash')
                }
                with open("copy_trades.jsonl", "a") as f:
                    f.write(json.dumps(trade_record) + "\n")
                logger.info(f"📝 Trade recorded to copy_trades.jsonl")
            except Exception as e:
                logger.error(f"Failed to save trade record: {e}")

            # Track Position
            if self.position_manager:
                self.position_manager.open_position(
                    token_id=asset_id,
                    qty=size_shares,
                    price=best_ask,
                    cost_usd=trade_size_usd,
                    trader=trader['name'],
                    question=activity.get('title', 'Unknown')
                )

            # Execute (Only if client available)
            if self.execution and hasattr(self.execution, 'client'):
                is_dry_run = getattr(self.execution, 'dry_run', True)
                
                if is_dry_run:
                    logger.info(f"[DRY RUN] Would BUY {size_shares:.2f} shares of {side} @ {best_ask}")
                    return
                
                args = OrderArgs(
                    price=best_ask,
                    size=size_shares,
                    side=BUY,
                    token_id=asset_id,
                    order_type=OrderType.FOK
                )
                resp = self.execution.client.create_and_post_order(args)
                logger.info(f"Copy Trade Sent: {resp}")
                
        except Exception as e:
            logger.error(f"Copy BUY Execution Failed: {e}")

    async def _execute_sell(self, trader, activity, asset_id, side):
        """Execute a SELL copy trade (close position)."""
        logger.info(f"🔻 COPYING SELL: {side} on {activity.get('title')}")
        
        # Check if we have a position to sell
        if not self.position_manager or not self.position_manager.has_position(asset_id):
            logger.warning(f"Cannot sell: No position for {asset_id[:20]}...")
            return
        
        try:
            from py_clob_client.clob_types import OrderArgs, OrderType
            from py_clob_client.order_builder.constants import SELL
            
            position = self.position_manager.get_position(asset_id)
            our_qty = position["qty"]
            
            book = await self.fetch_book(asset_id)
            if not book or not book['bids']:
                logger.warning("No liquidity to sell.")
                return
                
            best_bid = float(book['bids'][0]['price'])
            
            # Record Trade for Dashboard
            try:
                is_dry_run = getattr(self.execution, 'dry_run', True) if self.execution else True
                display_side = f"[DRY] SELL {side}" if is_dry_run else f"SELL {side}"
                trade_record = {
                    "timestamp": time.time(),
                    "trader": trader['name'],
                    "question": activity.get('title', 'Unknown'),
                    "side": display_side,
                    "price": best_bid,
                    "size_usd": our_qty * best_bid,
                    "tx": activity.get('transactionHash')
                }
                with open("copy_trades.jsonl", "a") as f:
                    f.write(json.dumps(trade_record) + "\n")
                logger.info(f"📝 SELL Trade recorded")
            except Exception as e:
                logger.error(f"Failed to save trade record: {e}")

            # Close Position (PNL tracking)
            success, pnl = self.position_manager.close_position(asset_id, our_qty, best_bid)
            if success:
                logger.info(f"💰 Position closed. Realized PNL: ${pnl:+.2f}")

            # Execute
            if self.execution and hasattr(self.execution, 'client'):
                is_dry_run = getattr(self.execution, 'dry_run', True)
                
                if is_dry_run:
                    logger.info(f"[DRY RUN] Would SELL {our_qty:.2f} shares @ {best_bid}")
                    return
                
                args = OrderArgs(
                    price=best_bid,
                    size=our_qty,
                    side=SELL,
                    token_id=asset_id,
                    order_type=OrderType.FOK
                )
                resp = self.execution.client.create_and_post_order(args)
                logger.info(f"SELL Trade Sent: {resp}")
                
        except Exception as e:
            logger.error(f"Copy SELL Execution Failed: {e}")

    async def fetch_book(self, token_id):
        # Quick helper or reuse existing
        url = f"https://clob.polymarket.com/book?token_id={token_id}"
        try:
            async with self.session.get(url) as resp:
                if resp.status == 200:
                    return await resp.json()
        except:
            pass
        return None
