import aiohttp
import asyncio
import logging
import json

logging.basicConfig(level=logging.INFO)
logger = logging.getLogger("DebugMarket")

async def inspect():
    url = "https://gamma-api.polymarket.com/markets?active=true&closed=false&limit=100" 
    async with aiohttp.ClientSession() as session:
             async with session.get(url) as resp:
                 all_markets = await resp.json()
    
    for m in all_markets:
        q = m.get('question', '')
        if 'Bitcoin' in q and 'reach' in q and '130,000' in q:
            logger.info(f"\n--- MATCH: {q} ---")
            logger.info(f"EndDate: {m.get('endDate')}")
            logger.info(f"Outcomes: {m.get('outcomes')}")
            logger.info(f"ClobIDs: {m.get('clobTokenIds')}")
            
            # Fetch Book for ID 0
            if m.get('clobTokenIds'):
                try:
                    ids = json.loads(m['clobTokenIds'])
                    id_0 = ids[0]
                    id_1 = ids[1]
                    logger.info(f"ID[0]: {id_0[:10]}...")
                    logger.info(f"ID[1]: {id_1[:10]}...")
                    
                    # Fetch Price 0
                    bk0 = await fetch_book(id_0)
                    if bk0 and bk0['asks']:
                         logger.info(f"Price[0] (Ask): {bk0['asks'][0]['price']}")
                    
                    # Fetch Price 1
                    bk1 = await fetch_book(id_1)
                    if bk1 and bk1['asks']:
                         logger.info(f"Price[1] (Ask): {bk1['asks'][0]['price']}")
                         
                except Exception as e:
                    logger.error(f"Error parsing IDs: {e}")

async def fetch_book(token_id):
    url = f"https://clob.polymarket.com/book?token_id={token_id}"
    async with aiohttp.ClientSession() as session:
        async with session.get(url) as resp:
            if resp.status == 200:
                return await resp.json()
    return None

if __name__ == "__main__":
    asyncio.run(inspect())
