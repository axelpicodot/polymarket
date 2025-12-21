from market_fetcher import MarketFetcher
import json

def debug():
    mf = MarketFetcher()
    markets = mf.fetch_active_markets(limit=3)
    
    if markets:
        print("Scraping successful. First market data:")
        print(json.dumps(markets[0], indent=2))
    else:
        print("No markets found or error occurred.")

if __name__ == "__main__":
    debug()
