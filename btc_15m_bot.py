"""
BTC 15-Minute Up/Down Trading Bot

Trades Polymarket's 15-minute BTC prediction markets.
Strategy: Simple momentum - if BTC is trending up in last N minutes, bet UP. Otherwise DOWN.
"""

import asyncio
import logging
import json
import os
import time
import aiohttp
from datetime import datetime, timezone
from dotenv import load_dotenv

load_dotenv()

logging.basicConfig(
    level=logging.INFO,
    format='%(asctime)s - %(name)s - %(levelname)s - %(message)s',
    handlers=[
        logging.FileHandler("btc_15m.log"),
        logging.StreamHandler()
    ]
)
logger = logging.getLogger("BTC15mBot")

# Config
GAMMA_API = "https://gamma-api.polymarket.com"
CLOB_API = "https://clob.polymarket.com"
BINANCE_API = "https://api.binance.com/api/v3"

# Strategy Parameters
LOOKBACK_MINUTES = 5  # Look at last 5 minutes of price action
MIN_EDGE = 0.02       # Minimum edge required (2%)
BET_SIZE_USD = 10.0   # Size per bet
MINUTES_BEFORE_CLOSE = 2  # Don't bet if less than 2 minutes to resolution


class BTC15MinBot:
    """
    Trades 15-minute BTC up/down markets on Polymarket.
    
    Flow:
    1. Find current active 15-min market
    2. Get BTC momentum signal (up/down)
    3. If edge exists, place bet
    4. Wait for resolution
    5. Auto-redeem
    """

    def __init__(self, clob_client=None, dry_run=True):
        self.clob_client = clob_client
        self.dry_run = dry_run
        self.session = None
        self.running = False
        self.positions = []
        
        # Stats
        self.stats = {
            "total_bets": 0,
            "wins": 0,
            "losses": 0,
            "total_wagered": 0.0,
            "total_pnl": 0.0
        }

    async def start(self):
        """Main loop."""
        self.running = True
        logger.info("🚀 BTC 15-Min Bot Started")
        
        async with aiohttp.ClientSession() as self.session:
            while self.running:
                try:
                    await self.trading_cycle()
                except Exception as e:
                    logger.error(f"Cycle error: {e}")
                
                # Check every 30 seconds
                await asyncio.sleep(30)

    async def stop(self):
        self.running = False
        logger.info("BTC 15-Min Bot Stopped")

    async def trading_cycle(self):
        """One trading cycle: find market, analyze, bet if edge."""
        
        # 1. Find active 15-min market
        market = await self.find_active_market()
        if not market:
            logger.debug("No active 15-min market found")
            return
        
        question = market.get('question', 'Unknown')
        condition_id = market.get('conditionId')
        end_time = market.get('endDate')
        
        if not condition_id or not end_time:
            return
        
        # Parse end time
        try:
            end_dt = datetime.fromisoformat(end_time.replace('Z', '+00:00'))
            now = datetime.now(timezone.utc)
            minutes_left = (end_dt - now).total_seconds() / 60
        except:
            return
        
        # Don't bet too close to resolution
        if minutes_left < MINUTES_BEFORE_CLOSE:
            logger.debug(f"Too close to resolution ({minutes_left:.1f} min left)")
            return
        
        if minutes_left > 15:
            logger.debug(f"Market hasn't started yet ({minutes_left:.1f} min to end)")
            return
        
        logger.info(f"📊 Active Market: {question[:50]}... | {minutes_left:.1f} min left")
        
        # 2. Get momentum signal
        signal, confidence = await self.get_momentum_signal()
        
        if signal is None:
            logger.warning("Could not get momentum signal")
            return
        
        logger.info(f"📈 Signal: {signal} (confidence: {confidence:.1%})")
        
        # 3. Get market prices
        token_ids = json.loads(market.get('clobTokenIds', '[]'))
        if len(token_ids) != 2:
            return
        
        # Determine which token is UP and which is DOWN
        # Convention: First token is usually YES (UP), second is NO (DOWN)
        token_up = token_ids[0]
        token_down = token_ids[1]
        
        prices = await self.get_token_prices(token_up, token_down)
        if not prices:
            return
        
        price_up, price_down = prices
        
        # 4. Calculate edge
        # If our signal is UP, our fair value for UP is our confidence
        if signal == "UP":
            fair_up = confidence
            edge = fair_up - price_up
            bet_token = token_up
            bet_side = "UP"
            bet_price = price_up
        else:
            fair_down = confidence
            edge = fair_down - price_down
            bet_token = token_down
            bet_side = "DOWN"
            bet_price = price_down
        
        logger.info(f"   Fair: {confidence:.1%} | Market: {bet_price:.1%} | Edge: {edge:+.1%}")
        
        # 5. Execute if edge is sufficient
        if edge > MIN_EDGE:
            await self.place_bet(
                condition_id=condition_id,
                question=question,
                token_id=bet_token,
                side=bet_side,
                price=bet_price,
                size_usd=BET_SIZE_USD
            )
        else:
            logger.info(f"   Edge too small ({edge:.1%} < {MIN_EDGE:.1%}), skipping")

    async def find_active_market(self):
        """Find the current active 15-minute BTC market."""
        try:
            # Calculate current 15-min window timestamp
            now = int(time.time())
            # Round to nearest 15-minute interval
            window_start = (now // 900) * 900
            
            # Try to find market by slug pattern
            slug = f"btc-updown-15m-{window_start}"
            
            url = f"{GAMMA_API}/markets?slug={slug}&active=true&closed=false&limit=5"
            
            async with self.session.get(url) as resp:
                if resp.status != 200:
                    # Fallback: search by tag
                    return await self.find_market_by_tag()
                markets = await resp.json()
            
            if markets:
                return markets[0]
            
            # Fallback: try next window
            next_window = window_start + 900
            slug = f"btc-updown-15m-{next_window}"
            url = f"{GAMMA_API}/markets?slug={slug}&active=true&closed=false&limit=5"
            
            async with self.session.get(url) as resp:
                if resp.status == 200:
                    markets = await resp.json()
                    if markets:
                        return markets[0]
            
            return await self.find_market_by_tag()
            
        except Exception as e:
            logger.error(f"Error finding market: {e}")
            return None

    async def find_market_by_tag(self):
        """Fallback: find 15-min BTC market by filtering."""
        try:
            url = f"{GAMMA_API}/markets?active=true&closed=false&limit=50"
            
            async with self.session.get(url) as resp:
                if resp.status != 200:
                    return None
                markets = await resp.json()
            
            for m in markets:
                q = m.get('question', '').lower()
                if 'bitcoin' in q and ('up or down' in q or 'updown' in q.replace(' ', '')):
                    # Check if it's a 15-min market (ends soon)
                    end_time = m.get('endDate')
                    if end_time:
                        try:
                            end_dt = datetime.fromisoformat(end_time.replace('Z', '+00:00'))
                            now = datetime.now(timezone.utc)
                            minutes_left = (end_dt - now).total_seconds() / 60
                            if 0 < minutes_left < 20:
                                return m
                        except:
                            continue
            
            return None
            
        except Exception as e:
            logger.error(f"Error in tag search: {e}")
            return None

    async def get_momentum_signal(self):
        """
        Get BTC momentum signal based on recent price action.
        Returns: (signal: "UP"/"DOWN", confidence: float 0-1)
        """
        try:
            # Get recent 1-minute candles from Binance
            url = f"{BINANCE_API}/klines?symbol=BTCUSDT&interval=1m&limit={LOOKBACK_MINUTES + 1}"
            
            async with self.session.get(url) as resp:
                if resp.status != 200:
                    return None, 0
                candles = await resp.json()
            
            if len(candles) < 2:
                return None, 0
            
            # Calculate momentum
            # Compare current price to price N minutes ago
            old_close = float(candles[0][4])  # First candle close
            current_close = float(candles[-1][4])  # Last candle close
            
            change_pct = (current_close - old_close) / old_close
            
            # Determine signal and confidence
            # Confidence increases with absolute momentum
            if change_pct > 0:
                signal = "UP"
                # Scale confidence: 0.1% move = 55% confidence, 1% move = 80% confidence
                confidence = min(0.5 + abs(change_pct) * 30, 0.85)
            else:
                signal = "DOWN"
                confidence = min(0.5 + abs(change_pct) * 30, 0.85)
            
            return signal, confidence
            
        except Exception as e:
            logger.error(f"Error getting momentum: {e}")
            return None, 0

    async def get_token_prices(self, token_up, token_down):
        """Get current market prices for UP and DOWN tokens."""
        try:
            # Get order books
            url_up = f"{CLOB_API}/book?token_id={token_up}"
            url_down = f"{CLOB_API}/book?token_id={token_down}"
            
            async with self.session.get(url_up) as resp:
                if resp.status != 200:
                    return None
                book_up = await resp.json()
            
            async with self.session.get(url_down) as resp:
                if resp.status != 200:
                    return None
                book_down = await resp.json()
            
            # Get best asks (price to buy)
            price_up = float(book_up['asks'][0]['price']) if book_up.get('asks') else 0.5
            price_down = float(book_down['asks'][0]['price']) if book_down.get('asks') else 0.5
            
            return price_up, price_down
            
        except Exception as e:
            logger.error(f"Error getting prices: {e}")
            return None

    async def place_bet(self, condition_id, question, token_id, side, price, size_usd):
        """Place a bet on the market."""
        shares = size_usd / price
        
        logger.info(f"🎲 BETTING {side}: {shares:.2f} shares @ {price:.2f} (${size_usd:.2f})")
        
        # Record the bet
        bet_record = {
            "timestamp": time.time(),
            "condition_id": condition_id,
            "question": question[:50],
            "side": side,
            "token_id": token_id,
            "price": price,
            "shares": shares,
            "size_usd": size_usd,
            "status": "pending"
        }
        
        self.positions.append(bet_record)
        self.stats["total_bets"] += 1
        self.stats["total_wagered"] += size_usd
        
        # Log to file
        try:
            with open("btc_15m_trades.jsonl", "a") as f:
                f.write(json.dumps(bet_record) + "\n")
        except:
            pass
        
        if self.dry_run:
            logger.info(f"[DRY RUN] Would buy {shares:.2f} shares of {side} @ {price:.2f}")
            return
        
        # Execute real trade
        if self.clob_client:
            try:
                from py_clob_client.clob_types import OrderArgs, OrderType
                from py_clob_client.order_builder.constants import BUY
                
                args = OrderArgs(
                    price=price,
                    size=shares,
                    side=BUY,
                    token_id=token_id,
                    order_type=OrderType.FOK
                )
                resp = self.clob_client.create_and_post_order(args)
                logger.info(f"Order placed: {resp}")
            except Exception as e:
                logger.error(f"Order failed: {e}")

    def get_stats(self):
        """Get trading statistics."""
        return self.stats.copy()


async def main():
    """Run the bot."""
    from py_clob_client.client import ClobClient
    
    host = "https://clob.polymarket.com"
    key = os.getenv("PK") or os.getenv("PRIVATE_KEY")
    chain_id = 137
    dry_run = os.getenv("DRY_RUN", "true").lower() == "true"
    
    clob_client = None
    if key:
        try:
            clob_client = ClobClient(host, key=key, chain_id=chain_id)
            logger.info("CLOB Client initialized")
        except Exception as e:
            logger.error(f"Failed to init CLOB: {e}")
    
    bot = BTC15MinBot(clob_client=clob_client, dry_run=dry_run)
    
    try:
        await bot.start()
    except KeyboardInterrupt:
        await bot.stop()


if __name__ == "__main__":
    asyncio.run(main())
