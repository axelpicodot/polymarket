import math
from datetime import datetime

class BTCModel:
    @staticmethod
    def calculate_fair_prob(spot_price, strike_price, expiry_timestamp, volatility, discount=0.03):
        """
        Calculates Prob(Spot >= Strike) at Expiry using Log-Normal distribution (Neutral Drift).
        
        Ref: Standard CDF of log-returns.
        z = ln(S/K) / (sigma * sqrt(t))
        Prob = N(z) for Call option ITM logic.
        But here 'Target' is Spot >= Strike.
        So we want Prob(S_T >= K).
        
        Under geometric Brownian motion with drift mu=0:
        ln(S_T / S_0) ~ N( -0.5*sigma^2*t, sigma^2*t )
        
        Prob(S_T >= K) = Prob( ln(S_T/S_0) >= ln(K/S_0) )
                       = 1 - NormCDF( (ln(K/S_0) + 0.5*sigma^2*t) / (sigma*sqrt(t)) )
                       
        Actually for simple 'neutral drift' without the Ito correction (often preferred for short term crypto):
        z = ln(S/K) / (sigma * sqrt(t))
        Prob = NormCDF(z)  <-- This means if S > K, Prob > 50%. Correct.
        """
        
        if spot_price <= 0 or strike_price <= 0 or volatility <= 0:
            return 0.0

        now = datetime.utcnow().timestamp()
        time_to_expiry_sec = expiry_timestamp - now
        
        if time_to_expiry_sec <= 0:
            return 1.0 if spot_price >= strike_price else 0.0
            
        time_to_expiry_years = time_to_expiry_sec / (365 * 24 * 3600)
        
        # simple z-score
        # z represents how many std devs the strike is away from current price
        # Positive z means Spot > Strike (ITM)
        
        # Using the standard Black-Scholes d2 term for Probability of Exercise (Risk Neutral)
        # d2 = (ln(S/K) + (r - 0.5*sigma^2)T) / (sigma*sqrt(T))
        # With r=0 (neutral):
        # d2 = (ln(S/K) - 0.5*sigma^2*T) / (sigma*sqrt(T))
        
        sigma_sqrt_t = volatility * math.sqrt(time_to_expiry_years)
        
        d2 = (math.log(spot_price / strike_price) - (0.5 * volatility**2 * time_to_expiry_years)) / sigma_sqrt_t
        
        # Prob(S_T >= K) = N(d2)
        
        prob = BTCModel.norm_cdf(d2)
        
        # Apply Settlement Discount (Execution Risk)
        # Higher discount if very close to expiry? 
        # For now, fixed.
        prob_adjusted = max(0.0, prob - discount)
        
        return prob_adjusted

    @staticmethod
    def norm_cdf(x):
        """Cumulative distribution function for the standard normal distribution"""
        return (1.0 + math.erf(x / math.sqrt(2.0))) / 2.0

if __name__ == "__main__":
    # Test cases
    s = 100000
    k = 100000
    v = 0.50
    # 1 year expiry
    expiry = datetime.utcnow().timestamp() + (365*24*3600) 
    
    p = BTCModel.calculate_fair_prob(s, k, expiry, v, discount=0)
    print(f"S={s}, K={k}, T=1yr, Vol=50% -> Prob: {p:.4f} (Should be slightly < 50% due to volatility drag)")
    
    # ITM
    s = 110000
    p = BTCModel.calculate_fair_prob(s, k, expiry, v, discount=0)
    print(f"S={s}, K={k} -> Prob: {p:.4f}")
