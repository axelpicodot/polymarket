import logging
import json
from decimal import Decimal

logger = logging.getLogger(__name__)

class ArbitrageEngine:
    def __init__(self, clob_client):
        self.client = clob_client

    def find_opportunities(self, markets):
        """
        Scans markets for YES + NO < 1.0 arbitrage opportunities.
        Returns a list of opportunities.
        """
        opportunities = []
        
        # Limit processing to avoid rate limits or slow loops
        # We can implement asyncio later for speed
        for market in markets[:10]: 
            try:
                token_ids = json.loads(market['clobTokenIds'])
                token_yes = token_ids[0]
                token_no = token_ids[1] # Assuming binary and ordered
                
                # Fetch Order Books
                # Note: This is sequential and slow. Production needs async or batching if available.
                book_yes = self.client.get_order_book(token_yes)
                book_no = self.client.get_order_book(token_no)
                
                # Get Best Asks (Lowest price someone is selling for)
                # py-clob-client returns asks ordered by price? 
                # "asks": [{"price": "0.99", "size": "100"}, ...]
                # Typically Asks are sorted ascending (cheapest first).
                
                ask_yes = self._get_best_ask(book_yes)
                ask_no = self._get_best_ask(book_no)
                
                if ask_yes and ask_no:
                    total_cost = ask_yes['price'] + ask_no['price']
                    
                    if total_cost < Decimal('1.00'): # Potential Profit!
                        logger.info(f"ARBITRAGE FOUND: {market['question']} | YES: {ask_yes['price']} + NO: {ask_no['price']} = {total_cost}")
                        opportunities.append({
                            "market_id": market['conditionId'],
                            "question": market['question'],
                            "token_yes": token_yes,
                            "token_no": token_no,
                            "price_yes": ask_yes['price'],
                            "price_no": ask_no['price'],
                            "total_cost": total_cost,
                            "max_size": min(ask_yes['size'], ask_no['size'])
                        })
            except Exception as e:
                logger.error(f"Error checking market {market.get('question', 'Unknown')}: {e}")
                continue
                
        return opportunities

    def _get_best_ask(self, order_book):
        """
        Extracts the best (lowest) ask from the order book.
        Returns {'price': Decimal, 'size': Decimal} or None
        """
        if not order_book.asks:
            return None
        
        # py-clob-client Asks are typically strings.
        # We need to find the lowest price.
        # Assuming the API sorts them, but let's be safe.
        
        best_price = Decimal('2.0')
        best_size = Decimal('0')
        found = False
        
        for ask in order_book.asks:
            try:
                p = Decimal(ask.price)
                s = Decimal(ask.size)
                if p < best_price:
                    best_price = p
                    best_size = s
                    found = True
            except:
                continue
                
        if found:
            return {'price': best_price, 'size': best_size}
        return None
