import requests
import json
from datetime import datetime

def fetch_btc_markets():
    url = "https://gamma-api.polymarket.com/markets?active=true&closed=false&limit=100"
    try:
        resp = requests.get(url)
        resp.raise_for_status()
        markets = resp.json()
        
        print(f"Fetched {len(markets)} markets. Filtering for BTC/Bitcoin...")
        
        btc_markets = []
        for m in markets:
            q = m.get('question', '')
            if 'Bitcoin' in q or 'BTC' in q:
                btc_markets.append(m)
                print(f"\nQuestion: {q}")
                print(f"End Date: {m.get('endDate')}")
                print(f"Market ID: {m.get('conditionId')}")
                print(f"Description: {m.get('description', 'N/A')[:100]}...")

        if not btc_markets:
            print("No BTC markets found in the top 100 active markets.")
            
    except Exception as e:
        print(f"Error: {e}")

if __name__ == "__main__":
    fetch_btc_markets()
