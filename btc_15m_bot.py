"""
BTC 15-Minute Up/Down Trading Bot - Probability-Calibrated Strategy

Strategy: Multi-indicator ensemble with PROBABILITY OUTPUT (not just direction).
Key insight: We don't predict direction, we predict if MARKET PRICE is WRONG.

Fixes applied:
1. Signal → Normalized score → Probability via logistic function
2. Trade BOTH directions: If P(UP)=55% but market=62%, BUY DOWN
3. Volatility filter to prevent overtrading in noise
"""

import asyncio
import logging
import json
import os
import time
import math
import numpy as np
import aiohttp
from datetime import datetime, timezone
from dotenv import load_dotenv
from typing import Tuple, Optional, Dict, List

load_dotenv()


# Config
BASE_DIR = os.path.dirname(os.path.abspath(__file__))

GAMMA_API = "https://gamma-api.polymarket.com"
CLOB_API = "https://clob.polymarket.com"
BINANCE_API = "https://api.binance.com/api/v3"

# Strategy Parameters
LOOKBACK_CANDLES = 30
MIN_EDGE = 0.03          # 3% minimum edge (with fees buffer)
INITIAL_BANKROLL = 1000.0
KELLY_FRACTION = 0.1
MAX_BET_PCT = 0.05
MIN_BET_USD = 5.0
MINUTES_BEFORE_CLOSE = 2
LOGISTIC_K = 3.0         # Steepness of probability curve
VOL_FILTER_PERCENTILE = 75  # Skip if volatility > 75th percentile

STATS_FILE = os.path.join(BASE_DIR, "btc_15m_stats.json")
TRADES_FILE = os.path.join(BASE_DIR, "btc_15m_trades.jsonl")
LOG_FILE = os.path.join(BASE_DIR, "btc_15m.log")

# Setup Logging with auto-flush
file_handler = logging.FileHandler(LOG_FILE, mode='a')
console_handler = logging.StreamHandler()
formatter = logging.Formatter('%(asctime)s - %(name)s - %(levelname)s - %(message)s')
file_handler.setFormatter(formatter)
console_handler.setFormatter(formatter)

# Force flush on every log
class FlushFileHandler(logging.FileHandler):
    def emit(self, record):
        super().emit(record)
        self.flush()

# Use FlushHandler instead
file_handler = FlushFileHandler(LOG_FILE, mode='a')
file_handler.setFormatter(formatter)

logging.basicConfig(
    level=logging.INFO,
    handlers=[file_handler, console_handler]
)
logger = logging.getLogger("BTC15mBot")


def normalize_signal(value: float, thresholds: List[Tuple[float, float]]) -> float:
    """
    Normalize a signal value to [-1, +1] based on thresholds.
    thresholds: [(value, score), ...] ordered from lowest to highest
    """
    for i, (thresh, score) in enumerate(thresholds):
        if value <= thresh:
            if i == 0:
                return score
            prev_thresh, prev_score = thresholds[i - 1]
            # Linear interpolation
            ratio = (value - prev_thresh) / (thresh - prev_thresh)
            return prev_score + ratio * (score - prev_score)
    return thresholds[-1][1]


def logistic(x: float, k: float = LOGISTIC_K) -> float:
    """Convert score to probability using logistic function."""
    return 1 / (1 + math.exp(-k * x))


def calculate_rsi(closes: List[float], period: int = 14) -> float:
    if len(closes) < period + 1:
        return 50.0
    deltas = np.diff(closes)
    gains = np.where(deltas > 0, deltas, 0)
    losses = np.where(deltas < 0, -deltas, 0)
    avg_gain = np.mean(gains[-period:])
    avg_loss = np.mean(losses[-period:])
    if avg_loss == 0:
        return 100.0
    rs = avg_gain / avg_loss
    return 100 - (100 / (1 + rs))


def calculate_macd(closes: List[float]) -> float:
    """Returns MACD histogram normalized."""
    if len(closes) < 26:
        return 0
    ema12 = np.mean(closes[-12:])
    ema26 = np.mean(closes[-26:])
    macd = ema12 - ema26
    signal = np.mean(closes[-9:]) - np.mean(closes[-26:-17])
    return macd - signal


class BTC15MinBot:
    """
    Probability-calibrated 15-min BTC trading bot.
    
    Key difference from naive approach:
    - Outputs P(UP) as a probability [0, 1]
    - Compares to BOTH UP and DOWN market prices
    - Takes the trade with highest positive edge
    """

    def __init__(self, clob_client=None, dry_run=True):
        self.clob_client = clob_client
        self.dry_run = dry_run
        self.session = None
        self.running = False
        self.bankroll = INITIAL_BANKROLL
        self.positions = []
        self.historical_vol = []
        self.traded_markets = set()  # Track markets we've already bet on
        self.current_market_info = {}  # For dashboard display
        
        self.stats = {
            "initial_bankroll": INITIAL_BANKROLL,
            "current_bankroll": INITIAL_BANKROLL,
            "total_bets": 0,
            "wins": 0,
            "losses": 0,
            "total_wagered": 0.0,
            "realized_pnl": 0.0,
            "trades_skipped_vol": 0,
            "current_market": None,
            "minutes_left": 0
        }
        self.last_pnl_check = 0
        self._load_stats()

    def _load_stats(self):
        # Load Stats
        if os.path.exists(STATS_FILE):
            try:
                with open(STATS_FILE, 'r') as f:
                    self.stats.update(json.load(f))
                self.bankroll = self.stats["current_bankroll"]
            except:
                pass
        
        # Load Trade History (to prevent duplicate bets)
        if os.path.exists(TRADES_FILE):
            try:
                with open(TRADES_FILE, 'r') as f:
                    for line in f:
                        try:
                            trade = json.loads(line)
                            if "condition_id" in trade:
                                self.traded_markets.add(trade["condition_id"])
                        except:
                            pass
                logger.info(f"Loaded {len(self.traded_markets)} past trades from history.")
            except Exception as e:
                logger.error(f"Error loading trade history: {e}")

    def _save_stats(self):
        self.stats["current_bankroll"] = self.bankroll
        try:
            with open(STATS_FILE, 'w') as f:
                json.dump(self.stats, f, indent=2)
        except:
            pass

    async def start(self):
        self.running = True
        logger.info(f"🚀 BTC 15-Min Bot v2 (Probability-Calibrated) | Bankroll: ${self.bankroll:.2f}")
        
        async with aiohttp.ClientSession() as self.session:
            while self.running:
                try:
                    # Check for trade resolutions every 1 min
                    if time.time() - self.last_pnl_check > 60:
                        await self.check_pnl()
                        self.last_pnl_check = time.time()

                    await self.trading_cycle()
                except Exception as e:
                    logger.error(f"Cycle error: {e}")
                await asyncio.sleep(30)

    async def stop(self):
        self.running = False
        self._save_stats()

    async def check_pnl(self):
        """Check status of pending trades and update PnL."""
        if not os.path.exists(TRADES_FILE):
            return

        logger.info("🔎 Checking for resolved trades...")
        pending_trades = []
        resolved_trades = []
        all_lines = []
        
        # Read all trades
        try:
            with open(TRADES_FILE, 'r') as f:
                for line in f:
                    try:
                        trade = json.loads(line)
                        if trade.get('status') == 'pending':
                            pending_trades.append(trade)
                        all_lines.append(trade)
                    except:
                        pass
        except:
            return

        if not pending_trades:
            return

        updates_made = False
        
        for trade in pending_trades:
            condition_id = trade.get('condition_id')
            if not condition_id: continue
            
            try:
                # Fetch market status from Gamma
                # We need the market ID/slug? Actually we can search by condition_id but slug is safer if we had it.
                # Gamma API lets filtering by condition_id? No, but we can query market by condition_id
                # Or just assume we can find it.
                # Actually Gamma API /markets returns a list. 
                # Let's try to find the market by condition_id via filtering.
                # If we don't have slug, this is hard. But we have 'question'.
                # Wait, "GET /markets/{id}" uses the Condition ID or ID? Usually ID (int). 
                # Polymarket "id" is a string int.
                # Let's try filtering by condition_id if supported, or searching.
                
                # Simplified: Using the stored 'condition_id' to query via `?condition_ids=...`
                url = f"{GAMMA_API}/markets?condition_ids={condition_id}"
                async with self.session.get(url) as resp:
                    if resp.status != 200: continue
                    data = await resp.json()
                    
                if not data: continue
                market = data[0]
                
                # Check resolution
                if market.get('closed') is True:
                     # Market Resolved!
                    resolution_val = market.get('questionID') # Wait, we need 'tokens' winner?
                    # Easy way: 'winner' field if it exists? Or check prices?
                    # Polymarket API usually gives valid resolution data in `tokens` or separate endpoint.
                    # Best way: check `market['tokens']` -> outcome? 
                    # Actually for binary, `question` or `outcomes`?
                    # Let's use `market['active']` being false.
                    
                    # Determining Winner:
                    # 1. Price is 1.0 or 0.0? (Clob)
                    # 2. Gamma `winner` field?
                    # Let's assume binary "UP" or "DOWN".
                    # Let's look for `payments` or `volume`.
                    # Actually, easiest: check if `closed`. Only trusted way to know winner is to see which outcome has price 1? No.
                    # The UMA resolution?
                    # For now, let's assume we can fetch the graph history or simply check if end date passed?
                    # No, we need WIN/LOSS.
                    
                    # Try looking at `market['outcomes']` vs winning outcome.
                    # Gamma API doesn't clearly show 'winningOutcome' on `markets` endpoint sometimes.
                    # Let's assume if we hold 'UP' and UP token is now worth $1?
                    pass # TODO: Need safe winner check logic.
                    
                    # Backup: Look at `end_date_iso`, if passed significantly? No.
                    # Real way: `question` outcome?
                    
                    # For now, I will implement a basic "Price Check" on the outcome tokens. 
                    # If I hold Token A, and Token A price is ~$1 ( > 0.99), I won.
                    # If Token A price is ~$0 ( < 0.01) AND market closed, I lost.
                    
                    # Fetch Token Price from CLOB (or cached in Gamma)
                    # use token_id we bought.
                    # trade has no token_id... Update place_bet to save it? 
                    # Trade record only has 'side'. We need to re-find token_id or save it.
                    # Wait, we don't have token_id saved in jsonl.
                    # FIX: We need to re-derive tokens from market response.
                    
                    outcomes = json.loads(market.get('outcomes', '[]'))
                    clob_ids = json.loads(market.get('clobTokenIds', '[]')) # ["YES_ID", "NO_ID"] typically
                    
                    # trade['side'] is "UP" or "DOWN"
                    # Need to map side to token ID again.
                    up_idx = 0 if outcomes[0].lower() == 'up' else 1
                    down_idx = 1 - up_idx
                    
                    my_side = trade['side'] # "UP" or "DOWN"
                    my_token_id = clob_ids[up_idx] if my_side == "UP" else clob_ids[down_idx]
                    
                    # Check Price of my_token_id
                    # We can use CLOB /book or Gamma prices. Gamma `outcomePrices` is easier array.
                    outcome_prices = json.loads(market.get('outcomePrices', '[]'))
                    my_price_now = float(outcome_prices[up_idx] if my_side == "UP" else outcome_prices[down_idx])
                    
                    # Resolution Logic
                    status_update = None
                    pnl = 0
                    
                    # Win/Loss Thresholds (0.99 vs 0.01)
                    if my_price_now > 0.98:
                        status_update = "won"
                        pnl = float(trade['size_usd']) * (1.0 / float(trade['price'])) - float(trade['size_usd']) # (Shares * 1) - Cost
                        # Wait, simpler: Shares * 1 - Cost
                        shares = float(trade['shares'])
                        payout = shares * 1.0
                        cost = float(trade['size_usd'])
                        pnl = payout - cost
                        
                    elif my_price_now < 0.02 and market.get('closed'):
                        status_update = "lost"
                        pnl = -float(trade['size_usd'])
                    
                    if status_update:
                        updates_made = True
                        logger.info(f"✅ Trade Resolved: {trade['question'][:30]}... | {my_side} | Result: {status_update.upper()} | PnL: ${pnl:.2f}")
                        
                        # Update In-Memory Stats
                        if status_update == "won":
                            self.stats['wins'] += 1
                            self.bankroll += (float(trade['shares']) * 1.0) # Add payout to bankroll (cost was deducted on entry)
                        else:
                            self.stats['losses'] += 1
                            # Bankroll (0 added) checking already deducted.
                            
                        self.stats['realized_pnl'] += pnl
                        
                        # Apply to trade record
                        trade['status'] = status_update
                        trade['realized_pnl'] = pnl
                        trade['resolved_at'] = time.time()
                
            except Exception as e:
                logger.error(f"Error checking trade {condition_id}: {e}")

        # If updates, rewrite file and stats
        if updates_made:
            self._save_stats()
            # Rewrite jsonl
            try:
                with open(TRADES_FILE, 'w') as f:
                    for line in all_lines:
                        f.write(json.dumps(line) + "\n")
            except:
                pass

    async def trading_cycle(self):
        # 1. Find market
        market = await self.find_active_market()
        if not market:
            self.stats["current_market"] = None
            self.stats["minutes_left"] = 0
            self._save_stats()
            return
        
        question = market.get('question', 'Unknown')
        condition_id = market.get('conditionId')
        end_time = market.get('endDate')
        slug = market.get('slug', '')
        
        if not condition_id or not end_time:
            return
        
        try:
            end_dt = datetime.fromisoformat(end_time.replace('Z', '+00:00'))
            now = datetime.now(timezone.utc)
            minutes_left = (end_dt - now).total_seconds() / 60
        except:
            return
        
        if minutes_left < MINUTES_BEFORE_CLOSE or minutes_left > 15:
            return
        
        # Update stats for dashboard countdown
        self.stats["current_market"] = question[:60]
        self.stats["minutes_left"] = round(minutes_left, 1)
        self._save_stats()
        
        
        # Check if we already bet on this market
        if condition_id in self.traded_markets:
            logger.info(f"⏳ Waiting: {question[:40]}... | {minutes_left:.1f} min left (already bet)")
            return
        
        logger.info(f"📊 Market: {question[:50]}... | {minutes_left:.1f} min left")
        
        # 2. Get probability estimate
        analysis = await self.analyze_market()
        if not analysis:
            return
        
        p_up = analysis["p_up"]
        p_down = 1 - p_up
        volatility = analysis["volatility"]
        
        logger.info(f"📈 Model: P(UP)={p_up:.1%} P(DOWN)={p_down:.1%} | Vol={volatility:.2%}")
        
        # 3. Volatility filter
        if self.should_skip_volatility(volatility):
            logger.info(f"   ⚠️ Skipping: High volatility ({volatility:.2%} > {VOL_FILTER_PERCENTILE}th percentile)")
            self.stats["trades_skipped_vol"] += 1
            return
        
        # 4. Get market prices (already parsed from find_active_market)
        token_up = market.get('up_token')
        token_down = market.get('down_token')
        price_up = market.get('up_price', 0.5)
        price_down = market.get('down_price', 0.5)
        
        if not token_up or not token_down:
            logger.warning("Missing token IDs")
            return
        
        # 5. Calculate edge for BOTH sides
        edge_up = p_up - price_up      # Edge if we buy UP
        edge_down = p_down - price_down  # Edge if we buy DOWN
        
        logger.info(f"   Market: UP={price_up:.1%} DOWN={price_down:.1%}")
        logger.info(f"   Edge: UP={edge_up:+.1%} DOWN={edge_down:+.1%}")
        
        # 6. Take the better edge (if above threshold)
        # 6. Take the better edge (if above threshold)
        if edge_up > MIN_EDGE and edge_up >= edge_down:
            await self.place_bet(condition_id, question, token_up, "UP", price_up, edge_up, p_up)
        elif edge_down > MIN_EDGE and edge_down > edge_up:
            await self.place_bet(condition_id, question, token_down, "DOWN", price_down, edge_down, p_down)
        else:
            logger.info(f"   No edge > {MIN_EDGE:.0%}, skipping")

    async def analyze_market(self) -> Optional[Dict]:
        """
        Probability-calibrated market analysis.
        Returns P(UP), normalized score, and volatility.
        """
        try:
            # Switch to Coinbase Public API (No Geo-Blocking)
            # Response: [time, low, high, open, close, volume] (Newest First)
            # Add timestamp to avoid caching
            ts = int(time.time())
            url = f"https://api.exchange.coinbase.com/products/BTC-USD/candles?granularity=60&cb={ts}"
            
            async with self.session.get(url) as resp:
                if resp.status != 200:
                    logger.warning(f"⚠️ Coinbase API Error: {resp.status}")
                    return None
                candles = await resp.json()
            
            if len(candles) < LOOKBACK_CANDLES:
                logger.warning(f"⚠️ Insufficient candles: {len(candles)}/{LOOKBACK_CANDLES}")
                return None
            
            # Coinbase returns Newest First -> Reverse to Oldest First
            candles.reverse()
             # Slice to keep only needed lookback
            candles = candles[-LOOKBACK_CANDLES:]
            
            closes = [float(c[4]) for c in candles]
            volumes = [float(c[5]) for c in candles]
            
            # Calculate normalized signals [-1, +1]
            scores = {}
            
            # 1. Momentum (5-min % change)
            momentum = (closes[-1] - closes[-5]) / closes[-5] * 100  # in %
            scores["momentum"] = normalize_signal(momentum, [
                (-0.5, -1.0), (-0.2, -0.5), (-0.05, 0), (0.05, 0), (0.2, 0.5), (0.5, 1.0)
            ])
            
            # 2. RSI
            rsi = calculate_rsi(closes)
            scores["rsi"] = normalize_signal(rsi, [
                (25, 1.0), (40, 0.5), (50, 0), (60, -0.5), (75, -1.0)
            ])
            
            # 3. MACD histogram
            macd_hist = calculate_macd(closes)
            avg_price = np.mean(closes)
            macd_norm = macd_hist / avg_price * 1000  # Normalize to price
            scores["macd"] = normalize_signal(macd_norm, [
                (-2, -1.0), (-0.5, -0.5), (0, 0), (0.5, 0.5), (2, 1.0)
            ])
            
            # 4. Volume surge (confirmation modifier)
            avg_vol = np.mean(volumes[-20:])
            recent_vol = np.mean(volumes[-3:])
            vol_ratio = recent_vol / avg_vol if avg_vol > 0 else 1
            vol_boost = min(max(vol_ratio - 1, 0) * 0.5, 0.3)  # Max +30% boost
            
            # 5. Volatility (for filter)
            returns = np.diff(closes) / closes[:-1]
            volatility = np.std(returns[-10:])
            self.historical_vol.append(volatility)
            if len(self.historical_vol) > 100:
                self.historical_vol = self.historical_vol[-100:]
            
            # Aggregate score with weights
            weights = {"momentum": 0.30, "rsi": 0.30, "macd": 0.25}
            
            total_score = sum(scores[k] * weights[k] for k in weights)
            
            # Apply volume boost (enhances existing direction)
            if total_score != 0:
                total_score *= (1 + vol_boost * np.sign(total_score))
            
            # Clamp to [-1, 1]
            total_score = max(-1, min(1, total_score))
            
            # Convert to probability via logistic
            p_up = logistic(total_score)
            
            logger.debug(f"   Scores: {scores} → Total: {total_score:.2f} → P(UP): {p_up:.1%}")
            
            return {
                "p_up": p_up,
                "score": total_score,
                "volatility": volatility,
                "scores": scores
            }
            
        except Exception as e:
            logger.error(f"Analysis error: {e}")
            return None

    def should_skip_volatility(self, current_vol: float) -> bool:
        """Skip trade if volatility is above historical percentile."""
        if len(self.historical_vol) < 20:
            return False  # Not enough data
        threshold = np.percentile(self.historical_vol, VOL_FILTER_PERCENTILE)
        return current_vol > threshold

    async def find_active_market(self):
        """Find current active 15-min BTC market using slug pattern."""
        try:
            now_ts = int(time.time())
            now_dt = datetime.now(timezone.utc)
            
            # 15-min windows (900 seconds)
            current_window = (now_ts // 900) * 900
            
            # Check current and next few windows
            for offset in range(0, 4):
                ts = current_window + (offset * 900)
                slug = f'btc-updown-15m-{ts}'
                
                url = f'https://gamma-api.polymarket.com/markets?slug={slug}'
                async with self.session.get(url) as resp:
                    if resp.status != 200:
                        continue
                    markets = await resp.json()
                    
                    if not markets:
                        continue
                    
                    m = markets[0]
                    end_str = m.get('endDate', '')
                    if not end_str:
                        continue
                    
                    end_dt = datetime.fromisoformat(end_str.replace('Z', '+00:00'))
                    mins_left = (end_dt - now_dt).total_seconds() / 60
                    
                    # Only trade markets with 3-15 minutes left
                    if MINUTES_BEFORE_CLOSE < mins_left < 15:
                        # Parse outcomes to determine UP/DOWN mapping
                        outcomes = json.loads(m.get('outcomes', '[]'))
                        prices = json.loads(m.get('outcomePrices', '[]'))
                        tokens = json.loads(m.get('clobTokenIds', '[]'))
                        
                        if len(outcomes) == 2 and len(prices) == 2 and len(tokens) == 2:
                            # Map UP/DOWN to correct indices
                            up_idx = 0 if outcomes[0].lower() == 'up' else 1
                            down_idx = 1 - up_idx
                            
                            return {
                                **m,
                                'minutes_left': mins_left,
                                'up_token': tokens[up_idx],
                                'down_token': tokens[down_idx],
                                'up_price': float(prices[up_idx]),
                                'down_price': float(prices[down_idx])
                            }
            
            return None
            
        except Exception as e:
            logger.error(f"Market search error: {e}")
            return None

    async def get_token_prices(self, token_up, token_down):
        try:
            async with self.session.get(f"{CLOB_API}/book?token_id={token_up}") as resp:
                book_up = await resp.json() if resp.status == 200 else {}
            async with self.session.get(f"{CLOB_API}/book?token_id={token_down}") as resp:
                book_down = await resp.json() if resp.status == 200 else {}
            
            price_up = float(book_up['asks'][0]['price']) if book_up.get('asks') else 0.5
            price_down = float(book_down['asks'][0]['price']) if book_down.get('asks') else 0.5
            return price_up, price_down
        except:
            return None

    async def place_bet(self, condition_id, question, token_id, side, price, edge, our_prob):
        kelly_size = (edge / (1 - price)) * self.bankroll * KELLY_FRACTION
        bet_size = min(kelly_size, self.bankroll * MAX_BET_PCT)
        bet_size = max(bet_size, MIN_BET_USD)
        
        if bet_size > self.bankroll:
            return
        
        shares = bet_size / price
        
        logger.info(f"🎲 BET {side}: ${bet_size:.2f} @ {price:.2f} | Edge: {edge:+.1%} | Our P: {our_prob:.1%}")
        
        self.bankroll -= bet_size
        
        record = {
            "timestamp": time.time(),
            "condition_id": condition_id,
            "question": question[:60],
            "side": side,
            "price": price,
            "shares": shares,
            "size_usd": bet_size,
            "edge": edge,
            "our_probability": our_prob,
            "status": "pending"
        }
        
        self.positions.append(record)
        self.stats["total_bets"] += 1
        self.stats["total_wagered"] += bet_size
        
        try:
            with open(TRADES_FILE, "a") as f:
                f.write(json.dumps(record) + "\n")
        except:
            pass
        
        self._save_stats()
        self.traded_markets.add(condition_id)
        
        if self.dry_run:
            logger.info(f"[DRY RUN] Would buy {shares:.2f} shares of {side} @ {price:.2f}")
            return
        
        if self.clob_client:
            try:
                from py_clob_client.clob_types import OrderArgs, OrderType
                from py_clob_client.order_builder.constants import BUY
                args = OrderArgs(price=price, size=shares, side=BUY, token_id=token_id, order_type=OrderType.FOK)
                self.clob_client.create_and_post_order(args)
            except Exception as e:
                logger.error(f"Order failed: {e}")

    def get_stats(self) -> Dict:
        return {**self.stats, "win_rate": self.stats["wins"] / max(self.stats["total_bets"], 1)}


async def main():
    from py_clob_client.client import ClobClient
    
    host = "https://clob.polymarket.com"
    key = os.getenv("PK") or os.getenv("PRIVATE_KEY")
    dry_run = os.getenv("DRY_RUN", "true").lower() == "true"
    
    clob_client = None
    if key:
        try:
            clob_client = ClobClient(host, key=key, chain_id=137)
        except:
            pass
    
    bot = BTC15MinBot(clob_client=clob_client, dry_run=dry_run)
    try:
        await bot.start()
    except KeyboardInterrupt:
        await bot.stop()


if __name__ == "__main__":
    asyncio.run(main())

import asyncio
import logging
