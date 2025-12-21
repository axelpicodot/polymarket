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
        url = f"https://api.binance.com/api/v3/ticker/price?symbol={self.symbol}"
        try:
            async with aiohttp.ClientSession() as session:
                async with session.get(url) as resp:
                    if resp.status != 200:
                        logger.error(f"Binance API Error: {resp.status}")
                        return
                    data = await resp.json()
                    
                    if 'price' not in data:
                        logger.error(f"Oracle Malformed Response: {data}")
                        return

                    self.price = float(data['price'])
                    self.last_update = time.time()
        except Exception as e:
            logger.error(f"Oracle Connection Error: {e}")

    async def update_volatility(self):
        # Fetch last 30 days of daily candles
        url = f"https://api.binance.com/api/v3/klines?symbol={self.symbol}&interval=1d&limit=30"
        async with aiohttp.ClientSession() as session:
            async with session.get(url) as resp:
                data = await resp.json()
                
                # Close prices are index 4
                closes = [float(x[4]) for x in data]
                
                if len(closes) < 2: return

                # Log returns: ln(P_t / P_{t-1})
                log_returns = np.diff(np.log(closes))
                
                # Daily Volatility (std dev of log returns)
                daily_vol = np.std(log_returns)
                
                # Annualize: Vol_daily * sqrt(365)
                annual_vol = daily_vol * np.sqrt(365)
                
                # Apply Floor
                self.volatility = max(annual_vol, self.min_vol_floor)
                
                logger.info(f"📊 Volatility Updated: {annual_vol:.2%} (Floored to {self.volatility:.2%})")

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
