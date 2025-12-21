import os
import time
import logging
from dotenv import load_dotenv

# Configure logging
logging.basicConfig(
    level=logging.INFO,
    format='%(asctime)s - %(name)s - %(levelname)s - %(message)s'
)
logger = logging.getLogger(__name__)

def main():
    load_dotenv()
    logger.info("Starting Polymarket Arbitrage Bot...")
    
from market_fetcher import MarketFetcher
from arbitrage_engine import ArbitrageEngine
from execution_client import ExecutionClient
from py_clob_client.client import ClobClient

def main():
    load_dotenv()
    logger.info("Starting Polymarket Arbitrage Bot...")
    
    # Initialize Clients
    # Note: We use public host for now. If user provided keys, we can add them.
    # For execution, we definitely need keys.
    host = "https://clob.polymarket.com"
    key = os.getenv("PK") or os.getenv("PRIVATE_KEY")
    chain_id = 137
    
    # Check for API keys if available for higher rate limits?
    # py-clob-client uses them if provided in creds
    
    try:
        # Assuming public read for now, unless keys used later
        clob_client = ClobClient(host, key=key, chain_id=chain_id)
    except Exception as e:
        logger.error(f"Failed to initialize CLOB client: {e}")
        return

    market_fetcher = MarketFetcher()
    arbitrage_engine = ArbitrageEngine(clob_client)
    execution_client = ExecutionClient(clob_client)

    try:
        while True:
            logger.info("Polling markets...")
            
            markets = market_fetcher.fetch_active_markets(limit=20) # Start small
            opportunities = arbitrage_engine.find_opportunities(markets)
            
            if opportunities:
                logger.info(f"Found {len(opportunities)} opportunities!")
                for opp in opportunities:
                    execution_client.execute_arbitrage(opp)
            else:
                logger.info("No arbitrage opportunities found.")
            
            time.sleep(5) # Poll every 5 seconds
    except KeyboardInterrupt:
        logger.info("Bot stopped by user.")
    except Exception as e:
        logger.error(f"An error occurred: {e}", exc_info=True)

if __name__ == "__main__":
    main()
