#!/bin/sh
# First-run setup for Linux and macOS:  ./setup.sh
command -v node >/dev/null 2>&1 || { echo "Node.js 22 or newer is needed. Get it from https://nodejs.org"; exit 1; }
cd "$(dirname "$0")" && exec node scripts/setup.mjs
