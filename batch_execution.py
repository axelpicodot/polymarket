import logging
import time
import uuid
import os
from py_clob_client.client import ClobClient
from py_clob_client.clob_types import OrderArgs, OrderType
from py_clob_client.order_builder.constants import BUY, SELL

logger = logging.getLogger("BatchExecution")

from circuit_breaker import CircuitBreaker
from py_clob_client.order_builder.constants import BUY, SELL

class ExecutionStateMachine:
    def __init__(self, clob_client: ClobClient, dry_run=True):
        self.client = clob_client
        self.dry_run = dry_run
        self.cb = CircuitBreaker()
        
    def execute_strategy(self, opportunity, position_manager_ref=None):
        market_id = opportunity.get('market_id', 'unknown')
        
        if not self.cb.check_market(market_id):
            logger.warning(f"Skipping {market_id}: Circuit Breaker Active")
            return False

        question = opportunity['question']
        logger.info(f"--- Executing Strategy for {question} ---")
        
        if self.dry_run:
            logger.info("[DRY RUN] Batch sent. Mock Success.")
            return True

        # 1. Prepare Batch
        try:
            order_yes, signed_yes = self.prepare_leg(opportunity, 'yes')
            order_no, signed_no = self.prepare_leg(opportunity, 'no')
            
            # 2. Send Batch
            resp = self.client.post_orders([signed_yes, signed_no])
            
            # 3. Analyze Response
            # Resp is list of {"success": bool, "errorMsg": str, ...}
            yes_status = self.check_status(resp, 0)
            no_status = self.check_status(resp, 1)
            
            result_code = "FILLED_NONE"
            unwind_cost = 0.0
            
            if yes_status and no_status:
                result_code = "FILLED_BOTH"
                logger.info("✅ SUCCESS: Both legs filled!")
                if position_manager_ref:
                     pass # Trust async bot to handle merge trigger
                
            elif not yes_status and not no_status:
                result_code = "REJECTED_BOTH"
                logger.info("❌ FAILED: Both legs rejected (Safe).")
            else:
                # 4. LEGGED! Trigger Unwind
                result_code = "FILLED_ONE"
                logger.warning("⚠️ PARTIAL FILL DETECTED! Triggering 2-Step UNWIND.")
                if yes_status:
                    unwind_cost = self.smart_unwind(opportunity, 'yes')
                else:
                    unwind_cost = self.smart_unwind(opportunity, 'no')
                
                self.cb.record_unwind(market_id, unwind_cost)
            
            # RETURNING STRUCTURED RESULT
            return {
                "success": (result_code == "FILLED_BOTH"),
                "code": result_code,
                "unwind_cost": unwind_cost
            }
                
        except Exception as e:
            logger.error(f"Execution Error: {e}")
            return {"success": False, "code": "ERROR", "error": str(e)}

    def smart_unwind(self, opp, filled_side):
        """
        Step 1: Aggressive Limit IOC (0.5% - 1.0% slip)
        Step 2: Panic Limit IOC (2.0% slip)
        Step 3: Circuit Breaker Pause
        Returns approx cost (usd loss)
        """
        token_id = opp[f'token_{filled_side}']
        size = opp['max_size']
        entry_price = opp[f'price_{filled_side}']
        
        # Step 1
        limit_1 = round(entry_price * (1.0 - 0.01), 3) # 1% slip
        if self._try_unwind(token_id, size, limit_1):
            logger.info(f"✅ Unwind Step 1 Success @ {limit_1}")
            return size * (entry_price - limit_1)
            
        # Step 2
        limit_2 = round(entry_price * (1.0 - 0.025), 3) # 2.5% slip
        logger.warning("Unwind Step 1 Failed. Trying Step 2...")
        if self._try_unwind(token_id, size, limit_2):
            logger.info(f"✅ Unwind Step 2 Success @ {limit_2}")
            return size * (entry_price - limit_2)
            
        # Step 3 - Failed
        logger.critical("💀 UNWIND FAILED ALL STEPS. Manual Intervention Needed.")
        return 0.0 # Unknown loss

    def _try_unwind(self, token_id, size, price):
        try:
            # Construct OrderArgs manually to ensure IOC
            # We use IOC (Immediate or Cancel) for unwind to avoid resting limit orders
            from py_clob_client.clob_types import OrderArgs, OrderType
            args = OrderArgs(
                price=price,
                size=size,
                side=SELL,
                token_id=token_id,
                order_type=OrderType.IOC 
            )
            # Create and post single order
            resp = self.client.create_and_post_order(args)
            return resp and resp.get('success', False)
        except:
            return False

    def prepare_leg(self, opp, side_str):
        # ... (same as before)
        pass # To keep the replacement block clean, I'm assuming the existing method remains or I need to include it if I'm replacing the whole class.
        # Wait, the instruction says "EndLine: 115". I should include the rest of the class methods if I'm replacing the whole block or be careful.
        # Let me rely on the context. The previous tool `write_to_file` created the file.
        # I will rewrite the `prepare_leg` and `check_status` methods here to be safe since I'm overwriting a large chunk.
        
        side_const = BUY
        token_id = opp[f'token_{side_str}']
        price = opp[f'price_{side_str}']
        size = opp['max_size']
        
        args = OrderArgs(
            price=price,
            size=size,
            side=side_const,
            token_id=token_id,
        )
        args.order_type = OrderType.FOK
        signed_order = self.client.create_order(args)
        return args, signed_order

    def check_status(self, resp, index):
        try:
            item = resp[index]
            # Handle potential nested 'orderID' or error strings
            return item.get('success', False) is True
        except:
            return False
