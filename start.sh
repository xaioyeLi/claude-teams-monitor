#!/bin/bash
cd /home/teams-monitor
LOG=/tmp/teams-monitor.log

echo "=== Starting at $(date) ===" >> "$LOG"

while true; do
  node --max-old-space-size=512 server.js >> "$LOG" 2>&1
  EXIT_CODE=$?
  echo "[$(date)] Process exited with code $EXIT_CODE, signal info above" >> "$LOG"
  
  if [ $EXIT_CODE -eq 0 ]; then
    echo "[$(date)] Clean exit, not restarting" >> "$LOG"
    break
  fi
  
  echo "[$(date)] Restarting in 3s..." >> "$LOG"
  sleep 3
done
