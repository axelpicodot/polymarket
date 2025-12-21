import aiohttp
import asyncio
import numpy as np
import logging
import time

logger = logging.getLogger("BTCOracle")

class BTCOracle:
    def __init__(self, symbol="BTCUSDT"):
        self.symbol = symbol
        self.price = 0.0
        self.volatility = 0.50 # Default fallback 50%
        self.last_update = 0
        self.min_vol_floor = 0.40 # 40% Annualized Floor
        
    async def start(self):
        """Initial fetch loop"""
        while True:
            try:
                await self.update_price()
                # Update volatility less frequently (every 1 hour)
                if time.time() - getattr(self, 'last_vol_update', 0) > 3600:
                    await self.update_volatility()
                    self.last_vol_update = time.time()
            except Exception as e:
                logger.error(f"Oracle Error: {e}")
            
            await asyncio.sleep(1) # Updates price every sec

    async def update_price(self):
        # Strategy: Coinbase -> Binance -> CoinGecko
        price = await self._fetch_price_coinbase()
        if not price:
            price = await self._fetch_price_binance()
        if not price:
             price = await self._fetch_price_coingecko()
        
        if price:
            self.price = price
            self.last_update = time.time()
        else:
            logger.error("All Oracle sources failed for Price.")

    async def _fetch_price_coinbase(self):
        url = "https://api.coinbase.com/v2/prices/BTC-USD/spot"
        try:
             async with aiohttp.ClientSession() as session:
                async with session.get(url) as resp:
                    if resp.status == 200:
                        data = await resp.json()
                        return float(data['data']['amount'])
        except Exception: pass
        return None

    async def _fetch_price_binance(self):
        url = f"https://api.binance.com/api/v3/ticker/price?symbol={self.symbol}"
        try:
             async with aiohttp.ClientSession() as session:
                async with session.get(url) as resp:
                    if resp.status == 200:
                        data = await resp.json()
                        return float(data['price'])
        except Exception: pass
        return None

    async def _fetch_price_coingecko(self):
        url = "https://api.coingecko.com/api/v3/simple/price?ids=bitcoin&vs_currencies=usd"
        try:
             async with aiohttp.ClientSession() as session:
                async with session.get(url) as resp:
                    if resp.status == 200:
                        data = await resp.json()
                        return float(data['bitcoin']['usd'])
        except Exception: pass
        return None

    async def update_volatility(self):
        # Strategy: Binance -> Coinbase
        vol = await self._fetch_vol_binance()
        if not vol:
            vol = await self._fetch_vol_coinbase()
        
        if vol:
            # Apply Floor
            self.volatility = max(vol, self.min_vol_floor)
            logger.info(f"📊 Volatility Updated: {vol:.2%} (Floored to {self.volatility:.2%})")
        else:
            logger.warning("Failed to update volatility. Keeping old value.")

    async def _fetch_vol_binance(self):
        url = f"https://api.binance.com/api/v3/klines?symbol={self.symbol}&interval=1d&limit=30"
        try:
            async with aiohttp.ClientSession() as session:
                async with session.get(url) as resp:
                    if resp.status != 200: return None
                    data = await resp.json()
                    # Close is index 4
                    closes = [float(x[4]) for x in data]
                    return self._calc_vol(closes)
        except Exception: return None

    async def _fetch_vol_coinbase(self):
        url = "https://api.exchange.coinbase.com/products/BTC-USD/candles?granularity=86400"
        try:
            headers = {"User-Agent": "Mozilla/5.0"}
            async with aiohttp.ClientSession() as session:
                async with session.get(url, headers=headers) as resp:
                    if resp.status != 200: return None
                    data = await resp.json()
                    # Data is [time, low, high, open, close, vol]
                    # Coinbase returns DESCENDING time (newest first).
                    # We need 30 days.
                    data = data[:30]
                    # Close is index 4
                    closes = [float(x[4]) for x in data]
                    # Since it's log returns, order doesn't impact magnitude of std dev, 
                    # but let's reverse to be chronological for correctness of "returns" concept
                    closes.reverse() 
                    return self._calc_vol(closes)
        except Exception: return None
        
    def _calc_vol(self, closes):
        if len(closes) < 2: return None
        log_returns = np.diff(np.log(closes))
        daily_vol = np.std(log_returns)
        return daily_vol * np.sqrt(365)

    def get_data(self):
        return {
            'price': self.price,
            'volatility': self.volatility,
            'timestamp': self.last_update
        }

if __name__ == "__main__":
    # Test
    logging.basicConfig(level=logging.INFO)
    oracle = BTCOracle()
    asyncio.run(oracle.start())
