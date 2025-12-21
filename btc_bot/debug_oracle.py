import aiohttp
import asyncio
import logging

logging.basicConfig(level=logging.INFO)
logger = logging.getLogger("DebugOracle")

async def test_binance():
    url = "https://api.binance.com/api/v3/ticker/price?symbol=BTCUSDT"
    logger.info(f"--- Testing Binance ({url}) ---")
    try:
        async with aiohttp.ClientSession() as session:
            async with session.get(url) as resp:
                logger.info(f"Status: {resp.status}")
                try:
                    data = await resp.json()
                    logger.info(f"Response: {data}")
                    if 'price' in data:
                        logger.info(f"✅ Success: ${float(data['price']):,.2f}")
                    else:
                        logger.error("❌ 'price' key missing")
                except Exception as e:
                    logger.error(f"Failed to parse JSON: {e}")
                    text = await resp.text()
                    logger.info(f"Raw Body: {text[:200]}")
    except Exception as e:
        logger.error(f"Connection Failed: {e}")

async def test_coinbase():
    url = "https://api.coinbase.com/v2/prices/BTC-USD/spot"
    logger.info(f"\n--- Testing Coinbase ({url}) ---")
    try:
        async with aiohttp.ClientSession() as session:
            async with session.get(url) as resp:
                logger.info(f"Status: {resp.status}")
                data = await resp.json()
                logger.info(f"Response: {data}")
                # Coinbase format: {'data': {'base': 'BTC', 'currency': 'USD', 'amount': '...'}}
                if 'data' in data and 'amount' in data['data']:
                    price = float(data['data']['amount'])
                    logger.info(f"✅ Success: ${price:,.2f}")
                else:
                     logger.error("❌ 'data.amount' missing")
    except Exception as e:
        logger.error(f"Connection Failed: {e}")

async def test_coingecko():
    url = "https://api.coingecko.com/api/v3/simple/price?ids=bitcoin&vs_currencies=usd"
    logger.info(f"\n--- Testing CoinGecko ({url}) ---")
    try:
        async with aiohttp.ClientSession() as session:
            async with session.get(url) as resp:
                logger.info(f"Status: {resp.status}")
                data = await resp.json()
                logger.info(f"Response: {data}")
                if 'bitcoin' in data and 'usd' in data['bitcoin']:
                    price = float(data['bitcoin']['usd'])
                    logger.info(f"✅ Success: ${price:,.2f}")
                else:
                    logger.error("❌ 'bitcoin.usd' missing")
    except Exception as e:
        logger.error(f"Connection Failed: {e}")

async def test_coinbase_candles():
    # Granularity 86400 = 1 day
    url = "https://api.exchange.coinbase.com/products/BTC-USD/candles?granularity=86400"
    logger.info(f"\n--- Testing Coinbase Candles ({url}) ---")
    headers = {"User-Agent": "Mozilla/5.0"}
    try:
        async with aiohttp.ClientSession() as session:
            async with session.get(url, headers=headers) as resp:
                logger.info(f"Status: {resp.status}")
                if resp.status == 200:
                    data = await resp.json()
                    logger.info(f"Fetched {len(data)} candles")
                    # data is list of [time, low, high, open, close, volume]
                    if len(data) > 0:
                        logger.info(f"Sample Candle: {data[0]}")
                        logger.info("✅ Success: Volatility data available")
                else:
                    logger.error(f"Failed: {await resp.text()}")
    except Exception as e:
        logger.error(f"Connection Failed: {e}")

async def main():
    await test_binance()
    await test_coinbase()
    await test_coingecko()
    await test_coinbase_candles()

if __name__ == "__main__":
    asyncio.run(main())
