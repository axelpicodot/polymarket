import asyncio
import websockets
import json

async def debug_wss():
    uri = "wss://ws-subscriptions-clob.polymarket.com/ws/market"
    async with websockets.connect(uri) as ws:
        print("Connected!")
        
        # Subscribe to one popular asset (US Recession 2025 YES)
        token_id = "104173557214744537570424345347209544585775842950109756851652855913015295701992"
        
        msg = {
            "assets_ids": [token_id],
            "type": "market"
        }
        await ws.send(json.dumps(msg))
        print("Subscribed.")
        
        async for message in ws:
            print(f"Received: {message}")
            break # Just one for now

if __name__ == "__main__":
    asyncio.run(debug_wss())
