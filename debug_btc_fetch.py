import requests
import json

BASE_URL = "https://gamma-api.polymarket.com/markets"

def test_query(name, params):
    print(f"--- Testing {name} ---")
    try:
        resp = requests.get(BASE_URL, params=params)
        data = resp.json()
        if isinstance(data, list):
            print(f"Count: {len(data)}")
            btc_count = sum(1 for m in data if "Bitcoin" in m.get("question", ""))
            print(f"BTC Match count: {btc_count}")
            # print sample
            if data:
                print(f"Sample: {data[0].get('question')}")
        else:
            print("Response not a list")
    except Exception as e:
        print(f"Error: {e}")
    print("\n")

# 1. Current Approach (Generic limit 100)
test_query("Generic Limit 100", {"active": "true", "closed": "false", "limit": "100"})

# 2. Tag Slug = bitcoin
test_query("Tag Slug = bitcoin", {"active": "true", "closed": "false", "limit": "100", "tag_slug": "bitcoin"})

# 3. Text Search (if supported via q or similar? usually gamma uses elasticsearch logic which might vary)
# Gamma docs usually suggest filtering via query params.
# Let's try 'q' or 'slug'
test_query("Query q=Bitcoin", {"active": "true", "closed": "false", "limit": "100", "q": "Bitcoin"})

# 4. Larger limit
test_query("Limit 500", {"active": "true", "closed": "false", "limit": "500"})
