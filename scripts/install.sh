#!/usr/bin/env bash
# One-command install on a fresh Ubuntu 22.04 / 24.04 server:
#   curl -fsSL https://raw.githubusercontent.com/ankurupadhyay2004-dot/x-agent/main/scripts/install.sh | bash
# Run it again any time to update the agent (your .env and data are kept).
set -euo pipefail
REPO="${XAGENT_REPO:-https://github.com/ankurupadhyay2004-dot/x-agent.git}"
DIR="${XAGENT_DIR:-$HOME/x-agent}"
REDIRECT="${XAGENT_REDIRECT:-https://ankurupadhyay2004-dot.github.io/x-agent/callback.html}"
SUDO=""; [ "$(id -u)" -ne 0 ] && SUDO="sudo"

echo "1/5 Installing system packages and Node.js 22..."
$SUDO apt-get update -y
$SUDO apt-get install -y git curl ca-certificates
# fonts for the post images: Inter for text, Noto Color Emoji for the icons on tier-list tiles
$SUDO apt-get install -y fonts-inter fonts-noto-color-emoji || echo "Could not install the image fonts; images will use a fallback font."
if ! command -v node >/dev/null || [ "$(node -v | cut -c2- | cut -d. -f1)" -lt 20 ]; then
  if [ -n "$SUDO" ]; then curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -; else curl -fsSL https://deb.nodesource.com/setup_22.x | bash -; fi
  $SUDO apt-get install -y nodejs
fi

echo "2/5 Getting the agent..."
if [ -d "$DIR/.git" ]; then git -C "$DIR" pull --ff-only; else git clone --depth 1 "$REPO" "$DIR"; fi
cd "$DIR"

echo "3/5 Installing the agent and the headless browser that draws the images..."
npm install --omit=dev --no-audit --no-fund
npx playwright install --with-deps chromium

if [ ! -f .env ]; then
  echo "4/5 Your keys. Paste each one and press Enter. Secrets are not shown while you paste."
  ask() { local v; if [ "$2" = secret ]; then read -r -s -p "$1: " v < /dev/tty; echo > /dev/tty; else read -r -p "$1: " v < /dev/tty; fi; printf '%s' "$v"; }
  MODE=manual; CID=""; CSEC=""; BEARER=""
  USEAPI=$(ask "Post through the paid X API? Most people answer n: the bot sends you finished posts and you post them yourself. [y/N]" plain)
  case "$USEAPI" in y|Y|yes|YES) MODE=api ;; esac
  if [ "$MODE" = api ]; then
    CID=$(ask "X Client ID" plain)
    CSEC=$(ask "X Client Secret" secret)
    BEARER=$(ask "X Bearer Token" secret)
  fi
  GEM=$(ask "Gemini API key" secret)
  TGT=$(ask "Telegram bot token (from @BotFather)" secret)
  CLAIM=$(head -c 12 /dev/urandom | od -An -tx1 | tr -d ' \n')
  umask 077
  cat > .env <<ENV
AGENT_MODE=$MODE
X_CLIENT_ID=$CID
X_CLIENT_SECRET=$CSEC
X_REDIRECT_URI=$REDIRECT
X_BEARER_TOKEN=$BEARER
GEMINI_API_KEY=$GEM
TELEGRAM_BOT_TOKEN=$TGT
TELEGRAM_CLAIM_CODE=$CLAIM
TELEGRAM_OWNER_ID=
ENV
  umask 022
else
  echo "4/5 Keeping your existing .env"
fi
chmod 600 .env

echo "5/5 Starting the agent as a service (starts on boot, restarts if it crashes)..."
$SUDO tee /etc/systemd/system/x-agent.service > /dev/null <<UNIT
[Unit]
Description=X agent
After=network-online.target
Wants=network-online.target

[Service]
WorkingDirectory=$DIR
ExecStart=$(command -v node) src/index.js
Restart=always
RestartSec=10
User=$(id -un)

[Install]
WantedBy=multi-user.target
UNIT
$SUDO systemctl daemon-reload
$SUDO systemctl enable x-agent >/dev/null
$SUDO systemctl restart x-agent

TOKEN=$(grep '^TELEGRAM_BOT_TOKEN=' .env | cut -d= -f2-)
CLAIM=$(grep '^TELEGRAM_CLAIM_CODE=' .env | cut -d= -f2- || true)
BOT=$(curl -fsS "https://api.telegram.org/bot$TOKEN/getMe" 2>/dev/null | sed -n 's/.*"username":"\([^"]*\)".*/\1/p' || true)
echo
echo "Done. The agent is running."
if [ -n "$BOT" ] && [ -n "$CLAIM" ]; then
  echo "Next: open this link on your phone and tap Start, so the bot answers only you:"
  echo "  https://t.me/$BOT?start=$CLAIM"
  if grep -q '^AGENT_MODE=api' .env; then echo "Then send /connect to the bot to link your X account."; else echo "Then send /help to the bot. Your first posts arrive at the next morning's draft time."; fi
else
  echo "The Telegram token did not work. Fix it with:  nano $DIR/.env   then:  $SUDO systemctl restart x-agent"
fi
echo "See what it's doing:  journalctl -u x-agent -f"
