#!/bin/bash
# Probe how large an eth_getLogs block range an RPC node accepts, and what it says when it refuses.
# Usage: bash test/probe-logs.sh https://ethereum-rpc.publicnode.com [address]
URL="${1:-https://ethereum-rpc.publicnode.com}"
ADDR="${2:-0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045}"   # any address; default vitalik.eth
USDC=0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48
TOPIC=0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef
PAD=$(printf '0x%064s' "${ADDR#0x}" | tr ' ' 0)

L=$(curl -s "$URL" -H 'content-type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"eth_blockNumber","params":[]}' | sed -E 's/.*"result":"(0x[0-9a-f]+)".*/\1/')
echo "node: $URL  latest block: $((L))"
for N in 100 1000 2000 5000 10000 50000 100000; do
  FROM=$(printf '0x%x' $((L - N)))
  BODY=$(curl -s -w '\n%{http_code}' "$URL" -H 'content-type: application/json' \
    -d "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"eth_getLogs\",\"params\":[{\"fromBlock\":\"$FROM\",\"toBlock\":\"latest\",\"address\":[\"$USDC\"],\"topics\":[\"$TOPIC\",null,\"$PAD\"]}]}")
  CODE=$(echo "$BODY" | tail -n1)
  TEXT=$(echo "$BODY" | sed '$d' | head -c 160 | tr '\n' ' ')
  printf '%7d blocks → HTTP %s  %s\n' "$N" "$CODE" "$TEXT"
  sleep 1
done
