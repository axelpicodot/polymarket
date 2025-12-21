import math
from datetime import datetime

class BTCModel:
    @staticmethod
    def calculate_fair_prob(spot_price, strike_price, expiry_timestamp, volatility, discount=0.03):
        if spot_price <= 0 or strike_price <= 0 or volatility <= 0: return 0.0

        now = datetime.utcnow().timestamp()
        time_to_expiry_sec = expiry_timestamp - now
        
        if time_to_expiry_sec <= 0: return 1.0 if spot_price >= strike_price else 0.0
            
        time_to_expiry_years = time_to_expiry_sec / (365 * 24 * 3600)
        
        sigma_sqrt_t = volatility * math.sqrt(time_to_expiry_years)
        
        # d2 for Risk Neutral Prob (N(d2))
        # d2 = (ln(S/K) + (r - 0.5v^2)t) / v*sqrt(t)
        # assuming r=0
        d2 = (math.log(spot_price / strike_price) - (0.5 * volatility**2 * time_to_expiry_years)) / sigma_sqrt_t
        
        prob = BTCModel.norm_cdf(d2)
        print(f"DEBUG: S={spot_price}, K={strike_price}, T={time_to_expiry_years:.2f}, Vol={volatility}")
        print(f"DEBUG: ln(S/K)={math.log(spot_price/strike_price):.4f}")
        print(f"DEBUG: sigma_sqrt_t={sigma_sqrt_t:.4f}")
        print(f"DEBUG: d2={d2:.4f}")
        print(f"DEBUG: raw_prob={prob:.4%}")
        
        prob_adjusted = max(0.0, prob - discount)
        return prob_adjusted

    @staticmethod
    def norm_cdf(x):
        return (1.0 + math.erf(x / math.sqrt(2.0))) / 2.0

expiry_2025 = datetime(2025, 12, 31).timestamp()
# S=88k, K=130k, Vol=40%
BTCModel.calculate_fair_prob(88384, 130000, expiry_2025, 0.40)
