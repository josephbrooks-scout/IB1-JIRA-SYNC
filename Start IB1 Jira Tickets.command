#!/bin/bash
# Double-click to start IB1 Jira Tickets on macOS. Keep the window open while you work.
cd "$(dirname "$0")" || exit 1
echo "IB1 Jira Tickets"

if ! command -v node >/dev/null 2>&1 || ! node -e "const [a,b]=process.versions.node.split('.').map(Number);process.exit(a>22||(a===22&&b>=18)?0:1)"; then
  echo "Node.js 22.18 or newer is required. Install the LTS version from https://nodejs.org, then double-click this file again."
  open https://nodejs.org
  read -r -p "Press Enter to close."
  exit 1
fi

if command -v git >/dev/null 2>&1 && [ -d .git ]; then
  if git pull --ff-only --quiet 2>/dev/null; then echo "Tool is up to date."; else echo "Could not check for updates; using this copy."; fi
fi

if ! node scripts/ib1-jira-setup.ts --if-needed; then
  read -r -p "Setup did not finish. Press Enter to close."
  exit 1
fi

npm run jira:local:write -- --open
read -r -p "The app has stopped. Press Enter to close."
