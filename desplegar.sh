#!/usr/bin/env bash
# Levanta 2 anvil (A:8545 chainId 31337, B:8546 chainId 31338), despliega, arranca 7 validadores (comité de 3 al azar) y la web (8080).
set -euo pipefail
cd "$(dirname "$0")"
./parar.sh >/dev/null 2>&1 || true
mkdir -p .run
forge build -q
anvil --port 8545 --chain-id 31337 --block-time 1 --silent > .run/anvilA.log 2>&1 & echo $! > .run/anvilA.pid
anvil --port 8546 --chain-id 31338 --block-time 1 --silent > .run/anvilB.log 2>&1 & echo $! > .run/anvilB.pid
for p in 8545 8546; do
  until curl -s -X POST -H 'content-type: application/json' --data '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}' http://127.0.0.1:$p >/dev/null; do sleep 0.3; done
done
node validator/deploy.js > .run/deploy.log 2>&1 || { cat .run/deploy.log; exit 1; }
for i in 1 2 3 5 6 7 8; do
  VALIDATOR_INDEX=$i node validator/validator.js > .run/validator$i.log 2>&1 & echo $! > .run/validator$i.pid
done
python3 -m http.server 8080 --directory web > .run/web.log 2>&1 & echo $! > .run/web.pid
echo "Listo:  web http://localhost:8080   RedA http://127.0.0.1:8545 (31337)   RedB http://127.0.0.1:8546 (31338)"
echo "Logs en .run/   ·  parar con ./parar.sh"
