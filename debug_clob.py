import os
from py_clob_client.client import ClobClient
from dotenv import load_dotenv

def debug_clob():
    load_dotenv()
    
    # Public read-only client
    host = "https://clob.polymarket.com"
    client = ClobClient(host, chain_id=137) 

    # Tokens from "US Recession 2025?"
    token_yes = "104173557214744537570424345347209544585775842950109756851652855913015295701992"
    token_no = "44528029102356085806317866371026691780796471200782980570839327755136990994869"

    print(f"Fetching Order Book for YES ({token_yes[:10]}...)...")
    try:
        book_yes = client.get_order_book(token_yes)
        print("YES Order Book (Top 3 Bids/Asks):")
        print("Bids:", book_yes.bids[:3])
        print("Asks:", book_yes.asks[:3])
    except Exception as e:
        print(f"Error fetching YES: {e}")

    print("-" * 20)

    print(f"Fetching Order Book for NO ({token_no[:10]}...)...")
    try:
        book_no = client.get_order_book(token_no)
        print("NO Order Book (Top 3 Bids/Asks):")
        print("Bids:", book_no.bids[:3])
        print("Asks:", book_no.asks[:3])
    except Exception as e:
        print(f"Error fetching NO: {e}")

if __name__ == "__main__":
    debug_clob()
