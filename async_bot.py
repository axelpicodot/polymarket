import asyncio
import websockets
import json
import logging
import time
import os
from decimal import Decimal
from dotenv import load_dotenv
import aiohttp
from py_clob_client.client import ClobClient
from batch_execution import ExecutionStateMachine
from auto_redeem import AutoRedeemManager
from position_manager import PositionManager, KPIMonitor
from ramp_manager import RampManager

# Configure logging to File AND Console
logging.basicConfig(
    level=logging.INFO,
    format='%(asctime)s - %(name)s - %(levelname)s - %(message)s',
    handlers=[
        logging.FileHandler("bot.log"),
        logging.StreamHandler()
    ]
)
logger = logging.getLogger("AsyncBot")

WSS_URL = "wss://ws-subscriptions-clob.polymarket.com/ws/market"

class OrderBook:
    def __init__(self):
        self.bids = {} 
        self.asks = {}
        self.last_update = 0

    def update(self, bids_data, asks_data):
        self.bids = {float(x['price']): float(x['size']) for x in bids_data}
        self.asks = {float(x['price']): float(x['size']) for x in asks_data}
        self.last_update = time.time()

    def get_vwap_cost(self, side, quantity):
        book = self.asks if side == 'buy' else self.bids
        sorted_prices = sorted(book.keys(), reverse=(side == 'sell'))
        remaining_qty = quantity
        total_cost = 0.0
        
        for price in sorted_prices:
            size_at_level = book[price]
            take_size = min(remaining_qty, size_at_level)
            total_cost += take_size * price
            remaining_qty -= take_size
            if remaining_qty <= 0:
                break
                
        if remaining_qty > 0:
            return None, None
        return total_cost, total_cost / quantity

class AsyncArbitrageBot:
    def __init__(self):
        self.books = {} 
        self.market_map = {} 
        self.running = True
        load_dotenv()
        self.dry_run = os.getenv("DRY_RUN", "true").lower() == "true"
        self.min_profit_spread = 0.002  # 0.2% minimum profit (more aggressive)
        self.taker_fee = 0.001 
        
        self.kpi = KPIMonitor()
        self.ramp = RampManager()
        
        # Initialize Execution Manager
        try:
            host = "https://clob.polymarket.com"
            key = os.getenv("PK") or os.getenv("PRIVATE_KEY")
            chain_id = 137
            self.clob_client = ClobClient(host, key=key, chain_id=chain_id)
            self.execution_manager = ExecutionStateMachine(self.clob_client, dry_run=self.dry_run)
        except Exception as e:
            logger.error(f"Failed to init execution client: {e}")
            self.execution_manager = None
            
        # Initialize Position Manager
        user_addr = os.getenv("POLYGON_ADDRESS") or "0x0000000000000000000000000000000000000000"
        self.position_manager = PositionManager(user_addr, dry_run=self.dry_run)
        
        # Auto-Redeem Manager
        self.redeem_manager = AutoRedeemManager(clob_client=self.clob_client, dry_run=self.dry_run)

    async def fetch_active_markets(self):
        logger.info("Fetching top 500 active markets...")
        async with aiohttp.ClientSession() as session:
            try:
                # Scan 500 markets for more arbitrage opportunities
                async with session.get("https://gamma-api.polymarket.com/markets?active=true&closed=false&order=volume:desc&limit=500") as resp:
                    resp.raise_for_status()
                    data = await resp.json()
            except Exception as e:
                logger.error(f"Failed to fetch markets: {e}")
                return []

        token_ids = []
        for m in data:
            if m.get('clobTokenIds') and m.get('active'):
                try:
                    t_ids = json.loads(m['clobTokenIds'])
                    if len(t_ids) == 2:
                        question = m['question']
                        market_id = m['conditionId']
                        self.market_map[t_ids[0]] = {'question': question, 'side': 'YES', 'pair_token': t_ids[1], 'market_id': market_id}
                        self.books[t_ids[0]] = OrderBook()
                        self.market_map[t_ids[1]] = {'question': question, 'side': 'NO', 'pair_token': t_ids[0], 'market_id': market_id}
                        self.books[t_ids[1]] = OrderBook()
                        token_ids.extend(t_ids)
                except:
                    continue
        return token_ids

    async def run(self):
        token_ids = await self.fetch_active_markets()
        if not token_ids: return

        # Keep alive loop
        while self.running:
            try:
                async with websockets.connect(WSS_URL) as ws:
                    logger.info(f"Connected to {WSS_URL}")
                    
                    # Batch subscriptions
                    batch_size = 20
                    for i in range(0, len(token_ids), batch_size):
                        chunk = token_ids[i:i+batch_size]
                        await ws.send(json.dumps({"assets_ids": chunk, "type": "market"}))
                        logger.info(f"Subscribed batch {i}-{i+len(chunk)}")
                        await asyncio.sleep(0.1)

                    last_merge_check = time.time()
                    
                    # Connection State
                    self.ws_last_msg_time = time.time()
                    self.last_heartbeat = time.time()
                    self.msg_count = 0
                    self.ignored_msg_counters = {} # token_id -> count

                    async for message in ws:
                        if not self.running: break
                        
                        now = time.time()
                        
                        # 2. WS Staleness Kill Switch
                        latency = now - self.ws_last_msg_time
                        if latency > 30.0:
                            logger.error(f"⚠️ WS STALE ({latency:.2f}s) > 30s. Force Reconnect.")
                            break # Break loop to reconnect
                        # Removed aggressive 0.5s check
                            # 500ms Pause - we just skip processing/trading this frame effectively
                            # But we still update the time to avoid loop break
                            # In a real event loop we might set a flag 'trading_paused'
                            pass 

                        self.ws_last_msg_time = now

                        # Periodic Merge Check (every 30s) or Reconciliation
                        if now - last_merge_check > 30:
                            await self.position_manager.scan_and_merge()
                            last_merge_check = now

                        try:
                            data = json.loads(message)
                            
                            # Count messages for heartbeat
                            self.msg_count = getattr(self, 'msg_count', 0) + 1
                            
                            # Heartbeat Log every 10s
                            if now - getattr(self, 'last_heartbeat', 0) > 10:
                                logger.info(f"💓 WS Alive | Idle: {latency:.2f}s | Msgs processed: {self.msg_count}")
                                self.last_heartbeat = now
                                self.msg_count = 0

                            if isinstance(data, list):
                                for update in data: await self.process_update(update)
                            elif isinstance(data, dict):
                                await self.process_update(data)
                        except json.JSONDecodeError:
                            if message == "PONG": continue
                            logger.debug(f"Ignored non-JSON msg: {message}")
                        except Exception as e:
                            logger.error(f"Msg Error: {e} | Raw: {message[:100]}")
            except Exception as e:
                logger.error(f"Connection error: {e}. Reconnecting in 5s...")
                await asyncio.sleep(5)

    async def process_update(self, update):
        if update.get("event_type") != "book": return
        token_id = update.get("asset_id")
        
        # 3. Data Integrity
        # If we see a gap or issue (hard to detect without sequence numbers), we might track here.
        # Simple check: if book is None (not in our map), we ignore and count.
        if token_id not in self.books:
             self.ignored_msg_counters[token_id] = self.ignored_msg_counters.get(token_id, 0) + 1
             if self.ignored_msg_counters[token_id] > 10:
                 logger.warning(f"Data Integrity: Too many ignored msgs for {token_id}. Requesting Snapshot (TODO).")
                 self.ignored_msg_counters[token_id] = 0
             return

        self.books[token_id].update(update.get("bids", []), update.get("asks", []))
        await self.check_arbitrage(token_id)
        
    def journal_event(self, event_type, data):
        """
        7. Structured JSON Journaling
        """
        entry = {
            "timestamp": time.time(),
            "event": event_type,
            "data": data
        }
        logger.info(f"📋 JOURNAL: {json.dumps(entry)}")
        # Ideally write to a separate journal.jsonl file


    async def check_arbitrage(self, token_id_a):
        meta_a = self.market_map[token_id_a]
        token_id_b = meta_a['pair_token']
        book_a = self.books[token_id_a]
        book_b = self.books[token_id_b]
        
        if book_b.last_update == 0: return 
            
        # CANARY SIZING
        best_a = min(book_a.asks.keys()) if book_a.asks else 0.5
        best_b = min(book_b.asks.keys()) if book_b.asks else 0.5
        
        est_set_price = best_a + best_b
        if est_set_price <= 0.01: est_set_price = 1.0 
        
        target_budget = self.ramp.get_current_budget() 
        target_shares = target_budget / est_set_price
        
        qty = float(target_shares)
        
        cost_a, avg_a = book_a.get_vwap_cost('buy', qty)
        cost_b, avg_b = book_b.get_vwap_cost('buy', qty)
        
        if cost_a is None or cost_b is None: return
        
        fee_mult = 1.0 + self.taker_fee
        total_cost = (avg_a * fee_mult) + (avg_b * fee_mult)
        
        # Log every scan periodically for debugging
        threshold = 1.0 - self.min_profit_spread
        if total_cost < 1.02:  # Only log if close to profitable
            logger.info(f"📊 Near-Opp: {meta_a['question'][:40]}... | YES:{avg_a:.3f} + NO:{avg_b:.3f} = {total_cost:.4f} (need <{threshold:.3f})")
        
        if total_cost < threshold:
            # Check Backlog Guard
            if self.position_manager.get_pending_count() > 5:
                logger.warning("Bot Paused: Merge Backlog High")
                return

            self.kpi.record_opp() 
            self.log_opportunity(meta_a['question'], avg_a, avg_b, total_cost)
            
            if self.execution_manager:
                 logger.info(f"🚀 Triggering Batch Execution for {meta_a['question']} (Size: {qty:.2f} shares / Budget: ${target_budget})")
                 
                 opp = {
                     'question': meta_a['question'],
                     'market_id': meta_a['market_id'], 
                     'price_yes': avg_a, 
                     'price_no': avg_b, 
                     'token_yes': meta_a['side'] == 'YES' and token_id_a or token_id_b,
                     'token_no': meta_a['side'] == 'NO' and token_id_a or token_id_b,
                     'max_size': qty
                 }

                 loop = asyncio.get_event_loop()
                 # Pass position manager for event-driven callback
                 result = await loop.run_in_executor(None, self.execution_manager.execute_strategy, opp)
                 
                 # Handle Structured Result if dict, else fallback (dry run bool)
                 success = False
                 code = "UNKNOWN"
                 unwind_cost = 0.0
                 
                 if isinstance(result, dict):
                     success = result.get('success', False)
                     code = result.get('code', 'UNKNOWN')
                     unwind_cost = result.get('unwind_cost', 0.0)
                 else:
                     success = bool(result) # Fallback
                 
                 # Journaling
                 self.journal_event("BATCH_EXECUTION", {
                     "question": meta_a['question'],
                     "market_id": meta_a['market_id'],
                     "budget": target_budget,
                     "shares": qty,
                     "cost": total_cost,
                     "result": code,
                     "unwind_cost": unwind_cost
                 })
                 
                 self.kpi.record_batch(success, unwound=(code == "FILLED_ONE"))
                 if unwind_cost > 0: self.kpi.record_unwind_cost(unwind_cost)
                 
                 self.ramp.record_batch(success, unwound=(code == "FILLED_ONE"))
                 
                 if success:
                     # Update Volume for Circuit Breaker
                     if hasattr(self.execution_manager, 'cb'):
                         self.execution_manager.cb.record_volume(total_cost * qty)

                     # Immediate Event Driven Merge
                     logger.info("⚡ Fast Path: Triggering Auto-Merge")
                     await self.position_manager.merge_now(meta_a['market_id'])

    def log_opportunity(self, question, price_a, price_b, total_cost):
        profit = 1.0 - total_cost
        msg = {
            "timestamp": time.time(),
            "question": question,
            "price_yes": price_a,
            "price_no": price_b,
            "cost": total_cost,
            "profit": profit
        }
        # Append to opportunities JSONL file for dashboard
        with open("opportunities.jsonl", "a") as f:
            f.write(json.dumps(msg) + "\n")
        logger.info(f"⚡ ARB: {question} | Cost: {total_cost:.4f} | Profit: {profit:.4f}")

if __name__ == "__main__":
    bot = AsyncArbitrageBot()
    try:
        asyncio.run(bot.run())
    except KeyboardInterrupt:
        pass
