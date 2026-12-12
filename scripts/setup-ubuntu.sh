#!/usr/bin/env bash
# Older name for the installer. Runs scripts/install.sh from this folder.
set -euo pipefail
cd "$(dirname "$0")/.."
XAGENT_DIR="$(pwd)" bash scripts/install.sh
