import logging
import json
import time
import os
import requests
from datetime import datetime, timedelta

logger = logging.getLogger("LeaderboardManager")

LEADERBOARD_FILE = "leaderboard.json"

class LeaderboardManager:
    def __init__(self):
        self.top_traders = []
        self.last_update = 0
        self.load_leaderboard()

    def load_leaderboard(self):
        if os.path.exists(LEADERBOARD_FILE):
            try:
                with open(LEADERBOARD_FILE, "r") as f:
                    data = json.load(f)
                    self.top_traders = data.get("traders", [])
                    self.last_update = data.get("last_update", 0)
                    logger.info(f"Loaded {len(self.top_traders)} traders from cache.")
            except Exception as e:
                logger.error(f"Failed to load leaderboard cache: {e}")

    def save_leaderboard(self):
        try:
            with open(LEADERBOARD_FILE, "w") as f:
                json.dump({
                    "traders": self.top_traders,
                    "last_update": self.last_update
                }, f, indent=2)
        except Exception as e:
            logger.error(f"Failed to save leaderboard: {e}")

    def should_update(self):
        # Update if empty or if it's Monday and we haven't updated today
        if not self.top_traders:
            return True
        
        now = datetime.now()
        # Monday is weekday 0
        is_monday = now.weekday() == 0
        
        last_dt = datetime.fromtimestamp(self.last_update)
        days_since = (now - last_dt).days
        
        if is_monday and days_since >= 1:
            return True
            
        return False

    def update_top_traders(self, force=False):
        if not force and not self.should_update():
            return
            
        logger.info("Updating Top 10 Traders from API...")
        url = "https://data-api.polymarket.com/v1/leaderboard?timePeriod=MONTH&orderBy=PNL&limit=50"
        
        try:
            resp = requests.get(url, timeout=10)
            resp.raise_for_status()
            data = resp.json()
            
            new_traders = []
            for item in data:
                wallet = item.get("proxyWallet") or item.get("userAddress") # In case key name changes
                if wallet:
                    new_traders.append({
                        "address": wallet,
                        "name": item.get("userName", "Unknown"),
                        "pnl": item.get("pnl", 0),
                        "rank": item.get("rank")
                    })
            
            if new_traders:
                self.top_traders = new_traders[:10] # Keep only Top 10 as requested
                self.last_update = time.time()
                self.save_leaderboard()
                logger.info(f"Successfully updated top traders. Retained Top {len(self.top_traders)}.")
            else:
                logger.warning("No traders found in API response.")
                
        except Exception as e:
            logger.error(f"Failed to fetch leaderboard: {e}")

    def get_traders(self):
        return self.top_traders
