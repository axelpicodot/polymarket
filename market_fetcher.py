import requests
import logging
import json

logger = logging.getLogger(__name__)

GAMMA_API_URL = "https://gamma-api.polymarket.com/markets"

class MarketFetcher:
    def __init__(self):
        self.session = requests.Session()

    def fetch_active_markets(self, limit=1000):
        """
        Fetches active markets sorted by volume to ensure liquidity.
        """
        params = {
            "active": "true",
            "closed": "false",
            "order": "volume:desc",
            "limit": limit or 1000,
            # We principally want 2-outcome markets for simple Yes/No arbitrage
            # But the API might not filter by outcome count directly? 
            # We'll filter in the processing step.
        }
        
        try:
            response = self.session.get(GAMMA_API_URL, params=params)
            response.raise_for_status()
            data = response.json()
            
            # Filter for markets that have 2 outcomes and CLOB token IDs
            valid_markets = []
            for m in data:
                if m.get('active') and m.get('clobTokenIds') and len(json.loads(m['clobTokenIds'])) == 2:
                    valid_markets.append(m)
                    
            logger.info(f"Fetched {len(data)} markets, {len(valid_markets)} are valid binary markets.")
            return valid_markets
        except Exception as e:
            logger.error(f"Error fetching markets: {e}")
            return []
