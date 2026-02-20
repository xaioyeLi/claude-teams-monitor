#!/bin/bash
echo ""
echo "  ========================================"
echo "   Claude Teams Monitor"
echo "   Press Ctrl+C to exit"
echo "  ========================================"
echo ""

# Check node
if ! command -v node &> /dev/null; then
    echo "[ERROR] Node.js not found! Please install Node.js first."
    echo "  curl -fsSL https://deb.nodesource.com/setup_18.x | sudo -E bash -"
    echo "  sudo apt-get install -y nodejs"
    exit 1
fi

# Install deps if needed
if [ ! -d "node_modules" ]; then
    echo "Installing dependencies..."
    npm install
    echo ""
fi

# Auto-detect Claude directory
if [ -z "$CLAUDE_DIR" ]; then
    if [ -d "$HOME/.claude" ]; then
        export CLAUDE_DIR="$HOME/.claude"
    fi
fi

echo "Claude data dir: ${CLAUDE_DIR:-$HOME/.claude}"
echo "Starting server on http://localhost:${PORT:-3456}"
echo ""

# Trap Ctrl+C to clean exit
cleanup() {
    echo ""
    echo "Server stopped. Goodbye!"
    exit 0
}
trap cleanup SIGINT SIGTERM

# Kill any existing instance on the same port
EXISTING=$(lsof -ti:${PORT:-3456} 2>/dev/null)
if [ -n "$EXISTING" ]; then
    echo "Stopping existing process on port ${PORT:-3456}..."
    kill $EXISTING 2>/dev/null
    sleep 1
fi

# Start server
node server.js

cleanup
