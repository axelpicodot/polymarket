"""
BTC 15-Minute Up/Down Trading Bot - Advanced Strategy

Trades Polymarket's 15-minute BTC prediction markets.
Strategy: Multi-indicator ensemble with RSI, MACD, momentum, and volume.
"""

import asyncio
import logging
import json
import os
import time
import numpy as np
import aiohttp
from datetime import datetime, timezone
from dotenv import load_dotenv
from typing import Tuple, Optional, Dict, List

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
LOOKBACK_CANDLES = 30    # Candles for indicator calculation
MIN_AGREEMENT = 0.55     # Minimum signal agreement (55%)
MIN_EDGE = 0.015         # Minimum edge (1.5%)
INITIAL_BANKROLL = 1000.0
KELLY_FRACTION = 0.1     # Use 10% Kelly for sizing
MAX_BET_PCT = 0.05       # Max 5% of bankroll per bet
MIN_BET_USD = 5.0
MINUTES_BEFORE_CLOSE = 2

# Stats file
STATS_FILE = "btc_15m_stats.json"
TRADES_FILE = "btc_15m_trades.jsonl"


def calculate_rsi(closes: List[float], period: int = 14) -> float:
    """Calculate RSI indicator."""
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
    rsi = 100 - (100 / (1 + rs))
    return rsi


def calculate_macd(closes: List[float]) -> Tuple[float, float, float]:
    """Calculate MACD, Signal, and Histogram."""
    if len(closes) < 26:
        return 0, 0, 0
    
    closes = np.array(closes)
    
    # EMA 12 and 26
    ema12 = np.mean(closes[-12:])  # Simplified EMA
    ema26 = np.mean(closes[-26:])
    
    macd_line = ema12 - ema26
    signal_line = np.mean(closes[-9:]) - np.mean(closes[-26:-17])  # Approximation
    histogram = macd_line - signal_line
    
    return macd_line, signal_line, histogram


def calculate_bollinger_position(closes: List[float], period: int = 20) -> float:
    """
    Calculate where price is within Bollinger Bands.
    Returns: -1 (below lower) to +1 (above upper), 0 is middle.
    """
    if len(closes) < period:
        return 0.0
    
    recent = closes[-period:]
    sma = np.mean(recent)
    std = np.std(recent)
    
    if std == 0:
        return 0.0
    
    current = closes[-1]
    upper = sma + 2 * std
    lower = sma - 2 * std
    
    if current >= upper:
        return 1.0
    elif current <= lower:
        return -1.0
    else:
        return (current - sma) / (2 * std)


class BTC15MinBot:
    """
    Advanced 15-minute BTC up/down trading bot.
    
    Strategy: Ensemble of indicators with weighted voting.
    - Momentum (25%): Price direction over last 5 minutes
    - RSI (25%): Oversold/overbought detection
    - MACD (20%): Trend strength and direction
    - Bollinger (15%): Mean reversion signals
    - Volume (15%): Confirmation via volume surge
    """

    def __init__(self, clob_client=None, dry_run=True):
        self.clob_client = clob_client
        self.dry_run = dry_run
        self.session = None
        self.running = False
        
        # Portfolio
        self.bankroll = INITIAL_BANKROLL
        self.positions = []
        
        # Stats
        self.stats = {
            "initial_bankroll": INITIAL_BANKROLL,
            "current_bankroll": INITIAL_BANKROLL,
            "total_bets": 0,
            "wins": 0,
            "losses": 0,
            "total_wagered": 0.0,
            "realized_pnl": 0.0,
            "best_streak": 0,
            "current_streak": 0
        }
        self._load_stats()

    def _load_stats(self):
        """Load stats from disk."""
        if os.path.exists(STATS_FILE):
            try:
                with open(STATS_FILE, 'r') as f:
                    self.stats.update(json.load(f))
                self.bankroll = self.stats["current_bankroll"]
                logger.info(f"Loaded stats: Bankroll ${self.bankroll:.2f}, PNL ${self.stats['realized_pnl']:+.2f}")
            except:
                pass

    def _save_stats(self):
        """Save stats to disk."""
        self.stats["current_bankroll"] = self.bankroll
        try:
            with open(STATS_FILE, 'w') as f:
                json.dump(self.stats, f, indent=2)
        except:
            pass

    async def start(self):
        """Main loop."""
        self.running = True
        logger.info(f"🚀 BTC 15-Min Bot Started | Bankroll: ${self.bankroll:.2f}")
        
        async with aiohttp.ClientSession() as self.session:
            while self.running:
                try:
                    await self.trading_cycle()
                except Exception as e:
                    logger.error(f"Cycle error: {e}")
                
                await asyncio.sleep(30)

    async def stop(self):
        self.running = False
        self._save_stats()
        logger.info("BTC 15-Min Bot Stopped")

    async def trading_cycle(self):
        """One trading cycle."""
        
        # 1. Find active market
        market = await self.find_active_market()
        if not market:
            return
        
        question = market.get('question', 'Unknown')
        condition_id = market.get('conditionId')
        end_time = market.get('endDate')
        
        if not condition_id or not end_time:
            return
        
        # Check timing
        try:
            end_dt = datetime.fromisoformat(end_time.replace('Z', '+00:00'))
            now = datetime.now(timezone.utc)
            minutes_left = (end_dt - now).total_seconds() / 60
        except:
            return
        
        if minutes_left < MINUTES_BEFORE_CLOSE or minutes_left > 15:
            return
        
        logger.info(f"📊 Market: {question[:50]}... | {minutes_left:.1f} min left")
        
        # 2. Get multi-signal analysis
        analysis = await self.analyze_market()
        if not analysis:
            return
        
        signal = analysis["signal"]
        confidence = analysis["confidence"]
        agreement = analysis["agreement"]
        
        logger.info(f"📈 Signal: {signal} | Confidence: {confidence:.1%} | Agreement: {agreement:.0%}")
        logger.info(f"   Indicators: {analysis['details']}")
        
        # 3. Check agreement threshold
        if agreement < MIN_AGREEMENT:
            logger.info(f"   Insufficient agreement ({agreement:.0%} < {MIN_AGREEMENT:.0%})")
            return
        
        # 4. Get prices
        token_ids = json.loads(market.get('clobTokenIds', '[]'))
        if len(token_ids) != 2:
            return
        
        token_up, token_down = token_ids[0], token_ids[1]
        prices = await self.get_token_prices(token_up, token_down)
        if not prices:
            return
        
        price_up, price_down = prices
        
        # 5. Calculate edge
        if signal == "UP":
            market_price = price_up
            bet_token = token_up
        else:
            market_price = price_down
            bet_token = token_down
        
        edge = confidence - market_price
        logger.info(f"   Fair: {confidence:.1%} | Market: {market_price:.1%} | Edge: {edge:+.1%}")
        
        # 6. Execute if edge sufficient
        if edge > MIN_EDGE:
            # Kelly sizing
            kelly_size = (edge / (1 - market_price)) * self.bankroll * KELLY_FRACTION
            bet_size = min(kelly_size, self.bankroll * MAX_BET_PCT)
            bet_size = max(bet_size, MIN_BET_USD)
            
            if bet_size > self.bankroll:
                logger.warning("Insufficient bankroll")
                return
            
            await self.place_bet(
                condition_id=condition_id,
                question=question,
                token_id=bet_token,
                side=signal,
                price=market_price,
                size_usd=bet_size,
                edge=edge,
                confidence=confidence
            )
        else:
            logger.info(f"   Edge too small ({edge:.1%} < {MIN_EDGE:.1%})")

    async def analyze_market(self) -> Optional[Dict]:
        """
        Multi-indicator analysis.
        Returns signal, confidence, agreement score, and details.
        """
        try:
            # Fetch candles
            url = f"{BINANCE_API}/klines?symbol=BTCUSDT&interval=1m&limit={LOOKBACK_CANDLES}"
            
            async with self.session.get(url) as resp:
                if resp.status != 200:
                    return None
                candles = await resp.json()
            
            if len(candles) < LOOKBACK_CANDLES:
                return None
            
            closes = [float(c[4]) for c in candles]
            volumes = [float(c[5]) for c in candles]
            
            # Calculate indicators
            signals = {}
            weights = {"momentum": 0.25, "rsi": 0.25, "macd": 0.20, "bollinger": 0.15, "volume": 0.15}
            
            # 1. Momentum (5-min)
            momentum_pct = (closes[-1] - closes[-5]) / closes[-5]
            if momentum_pct > 0.001:
                signals["momentum"] = ("UP", min(0.5 + momentum_pct * 20, 0.8))
            elif momentum_pct < -0.001:
                signals["momentum"] = ("DOWN", min(0.5 + abs(momentum_pct) * 20, 0.8))
            else:
                signals["momentum"] = ("NEUTRAL", 0.5)
            
            # 2. RSI
            rsi = calculate_rsi(closes)
            if rsi < 30:
                signals["rsi"] = ("UP", 0.7)  # Oversold → expect bounce
            elif rsi > 70:
                signals["rsi"] = ("DOWN", 0.7)  # Overbought → expect drop
            elif rsi < 45:
                signals["rsi"] = ("UP", 0.55)
            elif rsi > 55:
                signals["rsi"] = ("DOWN", 0.55)
            else:
                signals["rsi"] = ("NEUTRAL", 0.5)
            
            # 3. MACD
            macd, signal_line, histogram = calculate_macd(closes)
            if histogram > 0 and macd > 0:
                signals["macd"] = ("UP", 0.65)
            elif histogram < 0 and macd < 0:
                signals["macd"] = ("DOWN", 0.65)
            elif histogram > 0:
                signals["macd"] = ("UP", 0.55)
            elif histogram < 0:
                signals["macd"] = ("DOWN", 0.55)
            else:
                signals["macd"] = ("NEUTRAL", 0.5)
            
            # 4. Bollinger Position
            bb_pos = calculate_bollinger_position(closes)
            if bb_pos < -0.8:
                signals["bollinger"] = ("UP", 0.65)  # Below lower band → bounce
            elif bb_pos > 0.8:
                signals["bollinger"] = ("DOWN", 0.65)  # Above upper band → drop
            elif bb_pos < -0.3:
                signals["bollinger"] = ("UP", 0.55)
            elif bb_pos > 0.3:
                signals["bollinger"] = ("DOWN", 0.55)
            else:
                signals["bollinger"] = ("NEUTRAL", 0.5)
            
            # 5. Volume (confirmation)
            avg_vol = np.mean(volumes[-20:])
            recent_vol = np.mean(volumes[-3:])
            vol_ratio = recent_vol / avg_vol if avg_vol > 0 else 1
            
            # High volume reinforces the dominant signal
            if vol_ratio > 1.5:
                signals["volume"] = ("CONFIRM", 0.7)
            elif vol_ratio > 1.2:
                signals["volume"] = ("CONFIRM", 0.6)
            else:
                signals["volume"] = ("NEUTRAL", 0.5)
            
            # Aggregate signals
            up_score = 0.0
            down_score = 0.0
            
            for indicator, (direction, conf) in signals.items():
                if indicator == "volume":
                    continue  # Volume is a modifier
                weight = weights[indicator]
                if direction == "UP":
                    up_score += weight * conf
                elif direction == "DOWN":
                    down_score += weight * conf
            
            # Apply volume modifier
            vol_signal = signals.get("volume", ("NEUTRAL", 0.5))
            if vol_signal[0] == "CONFIRM" and vol_signal[1] > 0.5:
                if up_score > down_score:
                    up_score *= vol_signal[1] / 0.5
                else:
                    down_score *= vol_signal[1] / 0.5
            
            # Determine final signal
            total = up_score + down_score
            if total == 0:
                return None
            
            if up_score > down_score:
                final_signal = "UP"
                confidence = up_score / (up_score + down_score * 0.5)
                agreement = up_score / total
            else:
                final_signal = "DOWN"
                confidence = down_score / (down_score + up_score * 0.5)
                agreement = down_score / total
            
            # Cap confidence
            confidence = min(confidence, 0.80)
            
            details = {k: v[0] for k, v in signals.items()}
            
            return {
                "signal": final_signal,
                "confidence": confidence,
                "agreement": agreement,
                "details": details,
                "rsi": rsi,
                "macd_hist": histogram,
                "bb_pos": bb_pos,
                "momentum": momentum_pct * 100
            }
            
        except Exception as e:
            logger.error(f"Analysis error: {e}")
            return None

    async def find_active_market(self):
        """Find current active 15-min BTC market."""
        try:
            now = int(time.time())
            window_start = (now // 900) * 900
            
            # Try current and next window
            for offset in [0, 900]:
                ts = window_start + offset
                url = f"{GAMMA_API}/markets?active=true&closed=false&limit=100"
                
                async with self.session.get(url) as resp:
                    if resp.status != 200:
                        continue
                    markets = await resp.json()
                
                for m in markets:
                    q = m.get('question', '').lower()
                    if 'bitcoin' in q and 'up or down' in q:
                        end_time = m.get('endDate')
                        if end_time:
                            try:
                                end_dt = datetime.fromisoformat(end_time.replace('Z', '+00:00'))
                                now_dt = datetime.now(timezone.utc)
                                mins = (end_dt - now_dt).total_seconds() / 60
                                if 0 < mins < 20:
                                    return m
                            except:
                                continue
            
            return None
            
        except Exception as e:
            logger.error(f"Market search error: {e}")
            return None

    async def get_token_prices(self, token_up, token_down):
        """Get current prices."""
        try:
            async with self.session.get(f"{CLOB_API}/book?token_id={token_up}") as resp:
                if resp.status != 200:
                    return None
                book_up = await resp.json()
            
            async with self.session.get(f"{CLOB_API}/book?token_id={token_down}") as resp:
                if resp.status != 200:
                    return None
                book_down = await resp.json()
            
            price_up = float(book_up['asks'][0]['price']) if book_up.get('asks') else 0.5
            price_down = float(book_down['asks'][0]['price']) if book_down.get('asks') else 0.5
            
            return price_up, price_down
        except:
            return None

    async def place_bet(self, condition_id, question, token_id, side, price, size_usd, edge, confidence):
        """Place bet and update bankroll."""
        shares = size_usd / price
        
        logger.info(f"🎲 BETTING {side}: ${size_usd:.2f} @ {price:.2f} (Edge: {edge:+.1%})")
        
        # Update bankroll
        self.bankroll -= size_usd
        
        # Record
        record = {
            "timestamp": time.time(),
            "condition_id": condition_id,
            "question": question[:60],
            "side": side,
            "token_id": token_id,
            "price": price,
            "shares": shares,
            "size_usd": size_usd,
            "edge": edge,
            "confidence": confidence,
            "status": "pending"
        }
        
        self.positions.append(record)
        self.stats["total_bets"] += 1
        self.stats["total_wagered"] += size_usd
        
        # Log to file
        try:
            with open(TRADES_FILE, "a") as f:
                f.write(json.dumps(record) + "\n")
        except:
            pass
        
        self._save_stats()
        
        if self.dry_run:
            logger.info(f"[DRY RUN] Would buy {shares:.2f} shares of {side} @ {price:.2f}")
            return
        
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

    def record_result(self, won: bool, payout: float):
        """Record trade result."""
        if won:
            self.stats["wins"] += 1
            self.stats["current_streak"] += 1
            self.stats["best_streak"] = max(self.stats["best_streak"], self.stats["current_streak"])
        else:
            self.stats["losses"] += 1
            self.stats["current_streak"] = 0
        
        self.bankroll += payout
        self.stats["realized_pnl"] = self.bankroll - self.stats["initial_bankroll"]
        self._save_stats()

    def get_stats(self) -> Dict:
        """Get current stats for dashboard."""
        win_rate = self.stats["wins"] / max(self.stats["total_bets"], 1)
        return {
            **self.stats,
            "win_rate": win_rate,
            "pending_bets": len([p for p in self.positions if p.get("status") == "pending"])
        }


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
        except:
            pass
    
    bot = BTC15MinBot(clob_client=clob_client, dry_run=dry_run)
    
    try:
        await bot.start()
    except KeyboardInterrupt:
        await bot.stop()


if __name__ == "__main__":
    asyncio.run(main())
