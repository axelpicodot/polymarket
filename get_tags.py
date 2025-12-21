import requests
import json

def get_tags():
    url = "https://gamma-api.polymarket.com/tags"
    try:
        resp = requests.get(url)
        if resp.status_code == 200:
            tags = resp.json()
            # Search for Bitcoin
            for t in tags:
                if 'bitcoin' in t.get('slug', '').lower() or 'bitcoin' in t.get('label', '').lower():
                    print(f"FOUND TAG: {t}")
        else:
            print(f"Failed to fetch tags: {resp.status_code}")
    except Exception as e:
        print(f"Error: {e}")

get_tags()
