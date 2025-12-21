import streamlit as st
import sys
import pandas as pd
import time
import os
import signal
import subprocess
import json

st.set_page_config(page_title="Polymarket HFT ⚡", layout="wide")

# --- Globals ---
ARB_BOT_SCRIPT = "async_bot.py"
ARB_LOG_FILE = "bot.log"
ARB_PID_FILE = "bot.pid"
ARB_OPPS_FILE = "opportunities.jsonl"

BTC_BOT_SCRIPT = "btc_bot.bot" # Module style execution
BTC_LOG_FILE = "btc_bot.log"
BTC_PID_FILE = "btc_bot.pid"

COPY_BOT_SCRIPT = "copy_bot.main"
COPY_LOG_FILE = "copy_bot.log"
COPY_PID_FILE = "copy_bot.pid"
LEADERBOARD_FILE = "leaderboard.json"

# BTC 15-Min Bot
BTC_15M_SCRIPT = "btc_15m_bot"
BTC_15M_LOG_FILE = "btc_15m.log"
BTC_15M_PID_FILE = "btc_15m.pid"
BTC_15M_STATS_FILE = "btc_15m_stats.json"
BTC_15M_TRADES_FILE = "btc_15m_trades.jsonl"

# --- Helper Functions ---

def is_process_running(pid_file):
    if os.path.exists(pid_file):
        try:
            with open(pid_file, 'r') as f:
                pid = int(f.read())
            os.kill(pid, 0)
            return True, pid
        except:
            return False, None
    return False, None

def start_process(script_name, pid_file, is_module=False):
    running, _ = is_process_running(pid_file)
    if running: return

    env = os.environ.copy()
    env["PYTHONUNBUFFERED"] = "1"
    python_executable = sys.executable
    
    cmd = [python_executable]
    if is_module:
        cmd.extend(["-m", script_name])
    else:
        cmd.append(script_name)
        
    process = subprocess.Popen(
        cmd,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        cwd=os.getcwd(),
        env=env
    )
    
    with open(pid_file, 'w') as f:
        f.write(str(process.pid))

def stop_process(pid_file):
    running, pid = is_process_running(pid_file)
    if running and pid:
        try:
            os.kill(pid, signal.SIGTERM)
        except:
            pass
    if os.path.exists(pid_file):
        os.remove(pid_file)

def render_log_tail(file_path):
    log_lines = []
    if os.path.exists(file_path):
        with open(file_path, 'r') as f:
            lines = f.readlines()
            # Show last 50 lines (less clutter)
            log_lines = lines[-50:]
            # No reverse for st.code, we want chronological usually? 
            # actually user prefers newest at top?
            # Let's keep newest at top (reverse) as per previous impl
            log_lines.reverse()
    
    # st.code is better for logs (read only)
    st.code("".join(log_lines), language="log")

# --- Views ---
# (Updated in main loop below)

# --- Views ---

def arbitrage_view():
    st.header("⚡ Arbitrage Bot")
    col1, col2 = st.columns([1, 1])
    
    running, pid = is_process_running(ARB_PID_FILE)
    
    with col1:
        st.subheader("Control")
        if running:
            st.success(f"Running (PID: {pid})")
            if st.button("🔴 Stop Arbitrage"):
                stop_process(ARB_PID_FILE)
                st.rerun()
        else:
            st.warning("Stopped")
            if st.button("🟢 Start Arbitrage"):
                # Clear files
                open(ARB_LOG_FILE, 'w').close()
                open(ARB_OPPS_FILE, 'w').close()
                start_process(ARB_BOT_SCRIPT, ARB_PID_FILE, is_module=False)
                time.sleep(1)
                st.rerun()
                
    with col2:
        st.subheader("Metrics")
        st.metric("Strategy", "Delta Neutral Arb")

    st.markdown("---")
    
    # KPIs
    st.subheader("📊 Statistics")
    kpi_file = "kpi.json"
    if os.path.exists(kpi_file):
        try:
            with open(kpi_file, 'r') as f:
                stats = json.load(f)
            k1, k2, k3 = st.columns(3)
            k1.metric("Opportunities", stats.get('opps_seen', 0))
            k2.metric("Orders Sent", stats.get('batches_sent', 0))
            k3.metric("Unwinds", stats.get('unwinds_triggered', 0))
        except: pass

    st.subheader("📜 Live Logs")
    render_log_tail(ARB_LOG_FILE)

def btc_view():
    st.header("₿ BTC Probabilistic Bot")
    st.info("Strategy: Log-Normal Fair Value Pricing vs Polymarket Orderbook")
    
    col1, col2 = st.columns([1, 1])
    
    running, pid = is_process_running(BTC_PID_FILE)
    
    with col1:
        st.subheader("Control")
        if running:
            st.success(f"Running (PID: {pid})")
            if st.button("🔴 Stop BTC Bot"):
                stop_process(BTC_PID_FILE)
                st.rerun()
        else:
            st.warning("Stopped")
            if st.button("🟢 Start BTC Bot"):
                open(BTC_LOG_FILE, 'w').close()
                start_process(BTC_BOT_SCRIPT, BTC_PID_FILE, is_module=True)
                time.sleep(1)
                st.rerun()
                
    with col2:
        st.subheader("Validation")
        st.metric("Oracle", "Binance Spot")
        st.metric("Model", "Neutral Drift")

    st.markdown("---")
    
    # BTC Stats
    st.subheader("📊 Trade History")
    trades = []
    if os.path.exists("btc_trades.jsonl"):
        with open("btc_trades.jsonl", "r") as f:
            for line in f:
                try: trades.append(json.loads(line))
                except: continue
                
    if trades:
        df = pd.DataFrame(trades)
        df['time'] = pd.to_datetime(df['timestamp'], unit='s').dt.strftime('%H:%M:%S')
        st.dataframe(
            df[['time', 'question', 'side', 'price', 'fair_prob', 'edge']].sort_values('timestamp', ascending=False),
            width="stretch"
        )
    else:
        st.info("No trades executed yet.")

    st.subheader("📜 Live Logs")
    render_log_tail(BTC_LOG_FILE)

def copy_view():
    st.header("©️ Copy Trading Bot")
    st.info("Strategy: Mirroring Top 10 Monthly Traders from Leaderboard")
    
    col1, col2 = st.columns([1, 1])
    
    running, pid = is_process_running(COPY_PID_FILE)
    
    with col1:
        st.subheader("Control")
        if running:
            st.success(f"Running (PID: {pid})")
            if st.button("🔴 Stop Copy Bot"):
                stop_process(COPY_PID_FILE)
                st.rerun()
        else:
            st.warning("Stopped")
            if st.button("🟢 Start Copy Bot"):
                open(COPY_LOG_FILE, 'w').close()
                # Run as module copy_bot.main
                start_process(COPY_BOT_SCRIPT, COPY_PID_FILE, is_module=True)
                time.sleep(1)
                st.rerun()
                
    with col2:
        st.subheader("Status")
        st.metric("Target", "Top 10 / Month")
        st.metric("Sizing", "Proportional ($1k Bankroll)")

    st.markdown("---")
    
    # Portfolio Stats
    st.subheader("💰 Portfolio Stats")
    STATS_FILE = "copy_stats.json"
    POSITIONS_FILE = "positions.json"
    
    col_s1, col_s2, col_s3, col_s4 = st.columns(4)
    
    if os.path.exists(STATS_FILE):
        try:
            with open(STATS_FILE, 'r') as f:
                stats = json.load(f)
            col_s1.metric("Initial Bankroll", f"${stats.get('initial_bankroll', 1000):.0f}")
            col_s2.metric("Total Invested", f"${stats.get('total_invested', 0):.2f}")
            col_s3.metric("Realized PNL", f"${stats.get('realized_pnl', 0):+.2f}")
            col_s4.metric("Total Trades", stats.get('total_trades', 0))
        except:
            col_s1.metric("Initial Bankroll", "$1,000")
            col_s2.metric("Total Invested", "$0")
            col_s3.metric("Realized PNL", "$0")
            col_s4.metric("Total Trades", 0)
    else:
        col_s1.metric("Initial Bankroll", "$1,000")
        col_s2.metric("Total Invested", "$0")
        col_s3.metric("Realized PNL", "$0")
        col_s4.metric("Total Trades", 0)

    # Open Positions
    st.subheader("📊 Open Positions")
    if os.path.exists(POSITIONS_FILE):
        try:
            with open(POSITIONS_FILE, 'r') as f:
                positions = json.load(f)
            if positions:
                pos_list = []
                for token_id, pos in positions.items():
                    pos_list.append({
                        "Question": pos.get('question', 'Unknown')[:50],
                        "Qty": f"{pos.get('qty', 0):.2f}",
                        "Avg Price": f"${pos.get('avg_price', 0):.2f}",
                        "Cost": f"${pos.get('cost_usd', 0):.2f}",
                        "Trader": pos.get('trader', 'Unknown')
                    })
                st.dataframe(pd.DataFrame(pos_list), width="stretch")
            else:
                st.info("No open positions.")
        except:
            st.info("No open positions.")
    else:
        st.info("No open positions.")
    
    # Leaderboard Display
    st.subheader("🏆 Current Leaderboard (Top 10)")
    if os.path.exists(LEADERBOARD_FILE):
        try:
            with open(LEADERBOARD_FILE, 'r') as f:
                data = json.load(f)
                traders = data.get('traders', [])
                if traders:
                    df = pd.DataFrame(traders)
                    # Simple table
                    st.dataframe(
                        df[['rank', 'name', 'pnl', 'address']],
                        width="stretch"
                    )
                else:
                    st.info("Leaderboard empty. Start bot to fetch.")
        except:
            st.error("Error reading leaderboard file.")

    st.markdown("---")
    st.subheader("📜 Recent Copy Trades")
    COPY_TRADES_FILE = "copy_trades.jsonl"
    if os.path.exists(COPY_TRADES_FILE):
        try:
            trades = []
            with open(COPY_TRADES_FILE, 'r') as f:
                for line in f:
                    try:
                        trades.append(json.loads(line))
                    except: pass
            
            if trades:
                df_trades = pd.DataFrame(trades)
                df_trades['time'] = pd.to_datetime(df_trades['timestamp'], unit='s').dt.strftime('%H:%M:%S')
                st.dataframe(
                    df_trades[['time', 'trader', 'question', 'side', 'price', 'size_usd']].sort_values('time', ascending=False),
                    width="stretch"
                )
            else:
                st.info("No trades recorded yet.")
        except Exception as e:
            st.error(f"Error reading trades: {e}")
    else:
        st.info("No trades recorded yet.")

    st.subheader("📜 Live Logs")
    render_log_tail(COPY_LOG_FILE)


def btc_15m_view():
    """BTC 15-Minute Up/Down Bot view."""
    st.header("🎰 BTC 15-Min Up/Down Bot")
    
    col1, col2 = st.columns([1, 3])
    
    with col1:
        st.subheader("🎛️ Controls")
        running, pid = is_process_running(BTC_15M_PID_FILE)
        
        if running:
            st.success(f"🟢 Running (PID: {pid})")
            if st.button("⏹️ Stop Bot", key="stop_15m"):
                stop_process(BTC_15M_PID_FILE)
                st.rerun()
        else:
            st.warning("🔴 Stopped")
            if st.button("▶️ Start Bot", key="start_15m"):
                start_process(BTC_15M_SCRIPT, BTC_15M_PID_FILE, is_module=False)
                st.rerun()
            
            # Reset button (only when stopped)
            if st.button("🗑️ Reset Stats & Logs", key="reset_15m"):
                # Clear all data files
                for f in [BTC_15M_STATS_FILE, BTC_15M_TRADES_FILE, BTC_15M_LOG_FILE]:
                    if os.path.exists(f):
                        os.remove(f)
                st.success("Stats, trades and logs cleared!")
                st.rerun()
    
    with col2:
        st.subheader("📊 Performance Stats")
        
        if os.path.exists(BTC_15M_STATS_FILE):
            try:
                with open(BTC_15M_STATS_FILE, 'r') as f:
                    stats = json.load(f)
                
                # Current market countdown
                current_market = stats.get('current_market')
                mins_left = stats.get('minutes_left', 0)
                if current_market:
                    st.info(f"⏱️ **{current_market}** — {mins_left:.1f} min left")
                
                c1, c2, c3, c4, c5 = st.columns(5)
                c1.metric("Bankroll", f"${stats.get('current_bankroll', 1000):.2f}")
                c2.metric("Total Bets", stats.get('total_bets', 0))
                
                wins = stats.get('wins', 0)
                total = stats.get('total_bets', 1)
                win_rate = wins / max(total, 1) * 100
                c3.metric("Win Rate", f"{win_rate:.1f}%")
                
                pnl = stats.get('realized_pnl', 0)
                c4.metric("Realized PNL", f"${pnl:+.2f}")
                c5.metric("Vol Skips", stats.get('trades_skipped_vol', 0))
                
                # Secondary stats
                c6, c7, c8 = st.columns(3)
                c6.metric("Wins", stats.get('wins', 0))
                c7.metric("Losses", stats.get('losses', 0))
                c8.metric("Total Wagered", f"${stats.get('total_wagered', 0):.2f}")
                
            except Exception as e:
                st.error(f"Error loading stats: {e}")
        else:
            st.info("No stats yet. Start the bot to begin trading.")
    
    st.markdown("---")
    st.subheader("📜 Recent Trades")
    
    if os.path.exists(BTC_15M_TRADES_FILE):
        try:
            trades = []
            with open(BTC_15M_TRADES_FILE, 'r') as f:
                for line in f:
                    try:
                        trades.append(json.loads(line))
                    except:
                        pass
            
            if trades:
                df = pd.DataFrame(trades[-20:])  # Last 20
                df['time'] = pd.to_datetime(df['timestamp'], unit='s').dt.strftime('%H:%M:%S')
                df['edge'] = df['edge'].apply(lambda x: f"{x*100:+.1f}%")
                df['our_prob'] = df.get('our_probability', df.get('confidence', 0.5)).apply(lambda x: f"{x*100:.0f}%")
                df['price'] = df['price'].apply(lambda x: f"{x*100:.0f}%")
                
                st.dataframe(
                    df[['time', 'side', 'price', 'edge', 'our_prob', 'size_usd', 'status']].iloc[::-1],
                    width="stretch"
                )
            else:
                st.info("No trades recorded yet.")
        except Exception as e:
            st.error(f"Error: {e}")
    else:
        st.info("No trades recorded yet.")
    
    st.markdown("---")
    st.subheader("📜 Live Logs")
    try:
        if os.path.exists(BTC_15M_LOG_FILE):
            size = os.path.getsize(BTC_15M_LOG_FILE)
            if size > 0:
                render_log_tail(BTC_15M_LOG_FILE)
            else:
                st.info("Log file is empty.")
        else:
            # Check if we're on cloud
            if os.path.exists("/mount/src"):
                st.info("📡 Logs only available locally (bot runs on your machine, not cloud)")
            else:
                st.info("No logs yet. Start the bot to see activity.")
    except Exception as e:
        st.error(f"Error reading logs: {e}")



# --- Main Layout ---

def main():
    st.title("Polymarket Bot Suite")
    
    # Sidebar Controls
    st.sidebar.header("Settings")
    auto_refresh = st.sidebar.checkbox("Enable Auto-Refresh", value=True)
    refresh_rate = st.sidebar.slider("Refresh Rate (s)", 1, 10, 2)
    
    tab1, tab2, tab3, tab4 = st.tabs(["⚡ Arbitrage", "₿ BTC Long", "🎰 BTC 15m", "©️ Copy Trading"])
    
    with tab1:
        arbitrage_view()
        
    with tab2:
        btc_view()
    
    with tab3:
        btc_15m_view()

    with tab4:
        copy_view()

    # Shared Auto Refresh
    if auto_refresh:
        time.sleep(refresh_rate)
        st.rerun()

if __name__ == "__main__":
    main()
