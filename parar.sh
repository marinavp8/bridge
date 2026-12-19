#!/usr/bin/env bash
cd "$(dirname "$0")"
for f in .run/*.pid; do [ -f "$f" ] && kill "$(cat "$f")" 2>/dev/null; rm -f "$f"; done
for p in 8545 8546 8080; do lsof -ti tcp:$p | xargs kill 2>/dev/null; done
echo "Parado"
