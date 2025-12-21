import requests
import json

BASE_URL = "https://gamma-api.polymarket.com/markets"

def find_tag_id():
    print("Fetching generic markets to find a Bitcoin one...")
    try:
        resp = requests.get(BASE_URL, params={"limit": "1000", "active": "true"})
        data = resp.json()
        
        for m in data:
            if "Bitcoin" in m.get("question", ""):
                print(f"\nFOUND: {m['question']}")
                print(f"Tags: {json.dumps(m.get('tags'), indent=2)}")
                if m.get('tags'):
                    # checking first tag
                    pass
                break
                
    except Exception as e:
        print(f"Error: {e}")

find_tag_id()
