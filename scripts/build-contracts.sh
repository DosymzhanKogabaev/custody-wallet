#!/bin/sh
# Rebuilds contracts/TestUSD.runtime.hex with the pinned Foundry image. The output is committed,
# so this is needed only after changing contracts/TestUSD.sol.
set -eu
cd "$(dirname "$0")/.."
docker run --rm -v "$(pwd)/contracts:/src:ro" ghcr.io/foundry-rs/foundry:v1.5.1 \
  "mkdir -p /tmp/p/src && cp /src/TestUSD.sol /tmp/p/src/ && cd /tmp/p && forge build --use 0.8.28 --optimize --optimizer-runs 200 -q && forge inspect TestUSD deployedBytecode" \
  >contracts/TestUSD.runtime.hex.new
mv contracts/TestUSD.runtime.hex.new contracts/TestUSD.runtime.hex
