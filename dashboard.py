import streamlit as st
import sys
import pandas as pd
import time
import os
import signal
import subprocess
import json

st.set_page_config(page_title="Polymarket HFT ⚡", layout="wide")

BOT_SCRIPT = "async_bot.py"
LOG_FILE = "bot.log"
OPPS_FILE = "opportunities.jsonl"
PID_FILE = "bot.pid"

def is_bot_running():
    if os.path.exists(PID_FILE):
        try:
            with open(PID_FILE, 'r') as f:
                pid = int(f.read())
            os.kill(pid, 0) # Check if process exists
            return True, pid
        except:
            return False, None
    return False, None

def start_bot():
    if is_bot_running()[0]: return
    # Clear logs
    open(LOG_FILE, 'w').close()
    open(OPPS_FILE, 'w').close()
    
    # Start process
    env = os.environ.copy()
    # Ensure unbuffered output
    env["PYTHONUNBUFFERED"] = "1"
    
    # Use the current python executable (compatible with Streamlit Cloud)
    python_executable = sys.executable
    process = subprocess.Popen(
        [python_executable, BOT_SCRIPT],
        stdout=subprocess.DEVNULL, # Logs strictly go to file via logging module
        stderr=subprocess.DEVNULL,
        cwd=os.getcwd(),
        env=env
    )
    
    with open(PID_FILE, 'w') as f:
        f.write(str(process.pid))

def stop_bot():
    running, pid = is_bot_running()
    if running and pid:
        try:
            os.kill(pid, signal.SIGTERM)
        except:
            pass
    if os.path.exists(PID_FILE):
        os.remove(PID_FILE)

def main():
    st.title("⚡ Polymarket HFT Bot Dashboard")
    
    col1, col2 = st.columns([1, 1])
    
    running, pid = is_bot_running()
    
    with col1:
        st.header("Control Center")
        if running:
            st.success(f"Bot is RUNNING (PID: {pid})")
            if st.button("🔴 Stop Bot"):
                stop_bot()
                st.rerun()
        else:
            st.warning("Bot is STOPPED")
            if st.button("🟢 Start Bot"):
                start_bot()
                time.sleep(1) # Wait for startup
                st.rerun()
                
    with col2:
        st.header("Metrics")
        st.metric("Mode", "Async HFT")
        
    st.markdown("---")
    
    # Logs and Opportunities
    
    # Live Logs Reader
    st.subheader("📜 Live Logs (tailing bot.log)")
    log_lines = []
    if os.path.exists(LOG_FILE):
        with open(LOG_FILE, 'r') as f:
            log_lines = f.readlines()[-50:] # Last 50 lines
            log_lines.reverse() # Newest first
    
    st.text_area("Logs", "".join(log_lines), height=300)
    
    # KPI Monitor logic
    st.subheader("📊 Performance KPIs")
    kpi_file = "kpi.json"
    
    # Check Logs for Canary Status (hacky but functional for now)
    # Ideally async_bot dumps state to file. 
    # Let's trust logs for now, or just show KPIs.
    
    if os.path.exists(kpi_file):
        try:
            with open(kpi_file, 'r') as f:
                stats = json.load(f)
            
            k1, k2, k3, k4 = st.columns(4)
            k1.metric("Opps Seen", stats.get('opps_seen', 0))
            k2.metric("Batches Sent", stats.get('batches_sent', 0))
            
            success = stats.get('batches_success', 0)
            failed = stats.get('batches_failed', 0)
            rate = (success / (success + failed) * 100) if (success + failed) > 0 else 0
            k3.metric("Win Rate", f"{rate:.1f}%")
            
            k4.metric("Unwinds", stats.get('unwinds_triggered', 0), delta_color="inverse")
        except:
            st.error("Error reading KPIs")

    st.markdown("---")
    st.info("🐥 **Canary Mode Active**: Bot starts with **$2.00** transactions. Budget will increase automatically if checks pass.")

    # Opportunities Table
    st.subheader("💰 Detected Arbitrages")
    opps = []
    if os.path.exists(OPPS_FILE):
        with open(OPPS_FILE, 'r') as f:
            for line in f:
                try:
                    opps.append(json.loads(line))
                except: continue
    
    if opps:
        df = pd.DataFrame(opps)
        df['time'] = pd.to_datetime(df['timestamp'], unit='s').dt.strftime('%H:%M:%S')
        st.dataframe(
            df[['time', 'question', 'cost', 'profit']].sort_values('timestamp', ascending=False),
            use_container_width=True
        )
    else:
        st.info("No opportunities detected yet.")

    # Auto-refresh
    if running:
        time.sleep(2)
        st.rerun()

if __name__ == "__main__":
    main()
