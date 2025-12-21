import asyncio
import logging
import os
import sys
import json
import aiohttp
from datetime import datetime

# Setup paths
sys.path.append(os.path.dirname(os.path.abspath(__file__)))

from copy_bot.leaderboard import LeaderboardManager
from copy_bot.copier import CopyBot
from execution_client import ExecutionClient
from py_clob_client.client import ClobClient

# Configure Logging
logging.basicConfig(level=logging.INFO, format='%(asctime)s - %(name)s - %(levelname)s - %(message)s')
logger = logging.getLogger("VERIFY")

class MockExecution:
    def __init__(self):
        self.client = "MockClobClient"
        self.dry_run = True

async def run_verification():
    logger.info("--- STARTING VERIFICATION ---")
    
    # 1. Load Leaderboard
    logger.info("1. Loading Leaderboard...")
    lb = LeaderboardManager()
    traders = lb.get_traders()
    if not traders:
        logger.error("❌ Leaderboard empty! Run the bot to fetch first.")
        return
    
    # 2. Test Detection (Fetching Activity) - Scan ALL traders for a real trade
    logger.info("\n2. Searching for REAL recent activity among Top 10...")
    
    found_activity = None
    active_trader = None
    
    async with aiohttp.ClientSession() as session:
        for trader in traders:
            url = f"https://data-api.polymarket.com/activity?user={trader['address']}&limit=5"
            async with session.get(url) as resp:
                if resp.status == 200:
                    activities = await resp.json()
                    for act in activities:
                        # Check if it's a valid trade type we support
                        if act.get('type') in ['BUY', 'SELL', 'TRADE', 'ORDER']:
                            found_activity = act
                            active_trader = trader
                            logger.info(f"✅ FOUND REAL ACTIVITY: {trader['name']} did {act['type']} on {act.get('title')}")
                            break
            if found_activity:
                break
                
    # 3. Test Follow & Execution Logic
    logger.info("\n3. Testing Follow & Place Logic with REAL DATA...")
    
    # Mock Client for safety (Dry Run is handled inside Copier, but we pass a MockExecution wrapper)
    # actually, we want the real logic to run, just not sending the POST.
    # The ExecutionFactory in bot constructs a real client.
    # We will use the class from verify script but ensure it doesn't mock too much.
    
    bot = CopyBot(lb, MockExecution()) 
    
    if found_activity:
        logger.info(json.dumps(found_activity, indent=2))
        
        # Override copy size for test visibility
        bot.copy_size_usd = 10.0 
        
        # REAL EXECUTION (No Mocking of fetch_book)
        # This will hit the real CLOB API for orderbook
        await bot.execute_copy(active_trader, found_activity)
        
    else:
        logger.error("❌ No recent BUY/SELL activity found among Top 10 traders to verify.")
    
    # 4. Skip Fallback Test for this run (User wants real data focus)

if __name__ == "__main__":
    asyncio.run(run_verification())
