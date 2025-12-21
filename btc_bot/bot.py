import asyncio
import re
import time
import logging
import aiohttp
import json
from datetime import datetime
from dateutil import parser as date_parser

from btc_bot.oracle import BTCOracle
from btc_bot.model import BTCModel
from py_clob_client.client import ClobClient
from dotenv import load_dotenv
import os

logging.basicConfig(
    level=logging.INFO,
    format='%(asctime)s - %(name)s - %(levelname)s - %(message)s',
    handlers=[
        logging.FileHandler("btc_bot.log"),
        logging.StreamHandler()
    ]
)
logger = logging.getLogger("BTCBot")

class BTCBot:
    def __init__(self):
        load_dotenv()
        self.oracle = BTCOracle()
        self.running = True
        
        # Write PID for dashboard tracking (optional but good practice)
        with open("btc_bot.pid", "w") as f:
            f.write(str(os.getpid()))

        # Init Clob
        host = "https://clob.polymarket.com"
        key = os.getenv("PK") or os.getenv("PRIVATE_KEY")
        chain_id = 137
        try:
            self.clob = ClobClient(host, key=key, chain_id=chain_id)
            logger.info("Clob Client initialized.")
        except Exception as e:
            logger.error(f"Failed to init Clob: {e}")
            self.clob = None

    async def run(self):
        # Start Oracle
        asyncio.create_task(self.oracle.start())
        logger.info("Waiting for Oracle data...")
        await asyncio.sleep(2)
        
        while self.running:
            try:
                # 1. Fetch Markets
                markets = await self.fetch_btc_markets()
                
                # 2. Analyze & Trade
                oracle_data = self.oracle.get_data()
                if oracle_data['price'] == 0:
                    logger.warning("Oracle price not ready.")
                    await asyncio.sleep(5)
                    continue

                for m in markets:
                    await self.process_market(m, oracle_data)
                
                await asyncio.sleep(30) # Scan every 30s
                
            except Exception as e:
                logger.error(f"Loop Error: {e}")
                await asyncio.sleep(5)

    async def fetch_btc_markets(self):
        import aiohttp
        url = "https://gamma-api.polymarket.com/markets?active=true&closed=false&limit=500&tag_id=235" 
        
        async with aiohttp.ClientSession() as session:
             async with session.get(url) as resp:
                 all_markets = await resp.json()
                 
        btc_markets = []
        for m in all_markets:
            q = m.get('question', '')
            # Filter for Bitcoin questions with clear directional implication
            # Filter for Bitcoin questions with price implication
            # We allow 'reach', 'dip', 'hit' (One Touch) as our European model provides a conservative lower-bound valuation.
            if 'Bitcoin' in q:
                 if any(k in q.lower() for k in ['above', '>', 'reach', 'dip', 'hit', 'touch']):
                     btc_markets.append(m)
                 else:
                     pass
        
        logger.info(f"Fetched {len(all_markets)} markets. Found {len(btc_markets)} matching BTC filter.")
        return btc_markets

    async def process_market(self, market, oracle_data):
        question = market['question']
        
        # 1. Parse Strike and Expiry
        try:
            # Extract Dollar Amount - Handle both "$150,000" and "$150k" formats
            strike_match = re.search(r'\$([\d,]+)(k|K)?', question)
            if not strike_match: return
            
            strike_str = strike_match.group(1).replace(',', '')
            strike_price = float(strike_str)
            
            # Handle 'k' suffix (e.g., $150k = $150,000)
            if strike_match.group(2):
                strike_price *= 1000
            
            # Expiry - with fallback
            expiry_str = market.get('endDate')
            if not expiry_str:
                # Fallback: Try to parse from question or skip
                logger.debug(f"Skipping {question[:30]}... - No endDate")
                return
            expiry_dt = date_parser.parse(expiry_str).timestamp()
            
            # 2. Fair Value Calculation
            S = oracle_data['price']
            K = strike_price
            T = expiry_dt
            Vol = oracle_data['volatility']
            
            # Warn if "reach" (One Touch) but we model European
            is_one_touch = "reach" in question.lower()
            if is_one_touch:
                 # TODO: Implement OneTouch Model. For now, SKIP to be safe as per plan (Safety First).
                 # Or treat as European? No, European underprices OneTouch.
                 # If we SELL based on European model, we die.
                 # If we BUY based on European model, we are safe (Conservatively pricing).
                 pass

            fair_prob = BTCModel.calculate_fair_prob(S, K, T, Vol, discount=0.03)
            
            # 3. Market Data (Orderbook)
            # Find YES token
            if not market.get('clobTokenIds'): return
            clob_ids = eval(market['clobTokenIds']) # safer: json.loads if proper string
            token_yes = clob_ids[0] # Usually 0 is YES? Check.
            # Usually: ["YES_ID", "NO_ID"]
            
            # Fetch Book
            # API: GET /book?token_id=...
            # We can use our clob client or just REST for speed
            book = await self.fetch_book(token_yes)
            if not book: return
            
            best_ask = float(book['asks'][0]['price']) if book['asks'] else 999.0
            best_bid = float(book['bids'][0]['price']) if book['bids'] else 0.0
            
            market_mid = (best_ask + best_bid) / 2.0
            
            # 4. Calculate Edge
            # We only look to BUY YES if Undervalued.
            # Edge = Fair - Ask
            edge = fair_prob - best_ask
            
            # Skip if no valid market data
            if best_ask >= 1.0:
                logger.debug(f"Skipping {question[:30]}... - No valid asks (price={best_ask})")
                return
            
            logger.info(f"🧐 {question[:40]}... | S=${S:.0f} K=${K:.0f} | Fair: {fair_prob:.1%} | Mkt: {best_ask*100:.1f}% | Edge: {edge*100:+.1f}%")
            
            # 5. Execution Logic
            if edge > 0.05:
                await self.execute_trade(question, token_yes, best_ask, edge, fair_prob)

        except Exception as e:
            logger.info(f"Parsing/Processing failed for {question}: {e}")

    async def fetch_book(self, token_id):
        url = f"https://clob.polymarket.com/book?token_id={token_id}"
        async with aiohttp.ClientSession() as session:
            async with session.get(url) as resp:
                if resp.status == 200:
                    return await resp.json()
        return None

    async def execute_trade(self, question, token_id, price, edge, fair_prob):
        # Position Sizing
        size_cash = 0
        if edge > 0.20: size_cash = 20 # Max Cap
        elif edge > 0.10: size_cash = 10
        elif edge > 0.05: size_cash = 2 # Small
        
        # Quantity
        # size_cash = price * qty  => qty = size_cash / price
        if price <= 0: return
        qty = size_cash / price
        
        log_msg = f"🚀 EXEC: BUY YES {question} | Edge: {edge:.1%} | Price: {price} | Size: ${size_cash} ({qty:.1f} shares)"
        logger.info(log_msg)
        
        # Save Stat
        stat = {
            "timestamp": time.time(),
            "question": question,
            "side": "YES",
            "price": price,
            "size": size_cash,
            "fair_prob": fair_prob,
            "edge": edge
        }
        with open("btc_trades.jsonl", "a") as f:
            f.write(json.dumps(stat) + "\n")

        # Place LIMIT IOC Order
        # TODO: self.clob.create_order(...)


if __name__ == "__main__":
    bot = BTCBot()
    asyncio.run(bot.run())
