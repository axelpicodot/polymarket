import asyncio
import logging
import os
import sys

# Add parent dir to path to import modules
sys.path.append(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from dotenv import load_dotenv
from py_clob_client.client import ClobClient
from execution_client import ExecutionClient
from copy_bot.leaderboard import LeaderboardManager
from copy_bot.copier import CopyBot

logging.basicConfig(
    level=logging.INFO,
    format='%(asctime)s - %(name)s - %(levelname)s - %(message)s',
    handlers=[
        logging.FileHandler("copy_bot.log"),
        logging.StreamHandler()
    ]
)
logger = logging.getLogger("CopyBotRunner")

async def main():
    load_dotenv()
    
    # Init Clients
    host = "https://clob.polymarket.com"
    key = os.getenv("PK") or os.getenv("PRIVATE_KEY")
    chain_id = 137
    
    try:
        clob_client = ClobClient(host, key=key, chain_id=chain_id)
        logger.info("Clob Client initialized.")
    except Exception as e:
        logger.error(f"Failed to init Clob: {e}")
        return

    execution_client = ExecutionClient(clob_client)
    
    # Init Copy Components
    leaderboard = LeaderboardManager()
    
    # Position Manager for tracking open positions & PNL
    from copy_bot.position_manager import PositionManager
    position_manager = PositionManager(initial_bankroll=1000.0)
    
    bot = CopyBot(leaderboard, execution_client, position_manager=position_manager)
    
    # Start
    await bot.start()

if __name__ == "__main__":
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        pass
