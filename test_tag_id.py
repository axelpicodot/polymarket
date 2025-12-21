import requests
import json

def test_tag_id():
    url = "https://gamma-api.polymarket.com/markets"
    params = {
        "active": "true",
        "closed": "false",
        "limit": "500",
        "tag_id": "235"
    }
    
    print(f"Querying with tag_id=235...")
    try:
        resp = requests.get(url, params=params)
        data = resp.json()
        print(f"Count: {len(data)}")
        
        # Check titles
        sample = [m['question'] for m in data[:20]]
        print(f"Sample: {json.dumps(sample, indent=2)}")
    except Exception as e:
        print(f"Error: {e}")

test_tag_id()
