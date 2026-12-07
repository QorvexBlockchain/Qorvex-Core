#!/usr/bin/env bash
#
# QORVEX local testnet manager.
#
# Runs real separate node processes on this computer, each with its own validator
# key, peer port, HTTP port and log file. They talk over the encrypted TCP transport.
#
# This is a LOCAL TESTNET. Several processes on one machine are not a decentralised
# network: one person controls every key and every process, and they all share one
# disk and one network stack. It exists to test the protocol, not to claim
# decentralisation.
#
# Usage:
#   bash scripts/testnet.sh init      create testnet-data/ (genesis + validator keys)
#   bash scripts/testnet.sh start     start every validator in the background
#   bash scripts/testnet.sh stop      stop the validators (data is kept)
#   bash scripts/testnet.sh status    ask each node for its status
#   bash scripts/testnet.sh logs      tail every node log
#   bash scripts/testnet.sh clean     stop and delete testnet-data/ (asks first)
#
# Environment overrides:
#   VALIDATORS=3 BASE_P2P=7001 BASE_RPC=8545 QORVEX_DATA=./testnet-data
#
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DATA="${QORVEX_DATA:-$ROOT/testnet-data}"
VALIDATORS="${VALIDATORS:-3}"
BASE_P2P="${BASE_P2P:-7001}"
BASE_RPC="${BASE_RPC:-8545}"
SUPPLY="${SUPPLY:-1000}"
CHAIN_ID="${CHAIN_ID:-qorvex-testnet-1}"
LOG_DIR="$DATA/logs"
PID_DIR="$DATA/pids"
# IMPORTANT: every validator gets its OWN data directory. They share the genesis file and
# the wallet directory, but never the block file: three processes appending to one file
# would interleave and duplicate blocks.
node_dir() { printf '%s' "$DATA/nodes/node-$1"; }

die() { echo "error: $*" >&2; exit 1; }

command_exists() { command -v "$1" >/dev/null 2>&1; }

# Resolve the Bun executable to an absolute path. `nohup` cannot run a shell function,
# so background nodes must be launched with the real binary.
if command_exists bun; then
  BUN_BIN="$(command -v bun)"
elif [ -n "${FREEBUFF_BUN:-}" ] && [ -x "$FREEBUFF_BUN" ]; then
  BUN_BIN="$FREEBUFF_BUN"
else
  die "bun is not installed (install it from https://bun.sh)"
fi

bun_cmd() { "$BUN_BIN" "$@"; }

# Poll a node's HTTP API until it answers or the deadline passes.
wait_ready() {
  local port="$1" attempts=60
  while [ "$attempts" -gt 0 ]; do
    if "$BUN_BIN" -e "const r=await fetch('http://127.0.0.1:$port/api/status',{signal:AbortSignal.timeout(500)});process.exit(r.ok?0:1)" >/dev/null 2>&1; then
      return 0
    fi
    sleep 0.25
    attempts=$((attempts - 1))
  done
  return 1
}

peer_list() {
  local self="$1" list=""
  for ((i = 0; i < VALIDATORS; i++)); do
    if [ "$i" -ne "$self" ]; then list="${list:+$list,}127.0.0.1:$((BASE_P2P + i))"; fi
  done
  printf '%s' "$list"
}

cmd_init() {
  if [ -f "$DATA/genesis.json" ]; then
    echo "testnet already exists at $DATA (use 'clean' first to make a new one)"
    return 0
  fi
  mkdir -p "$DATA"
  echo "creating $VALIDATORS-validator testnet in $DATA"
  bun_cmd run "$ROOT/src/cli/index.ts" init --dir "$DATA" --validators "$VALIDATORS" --supply "$SUPPLY" --chain-id "$CHAIN_ID"
  prepare_node_dirs
}

prepare_node_dirs() {
  for ((i = 0; i < VALIDATORS; i++)); do
    local dir
    dir="$(node_dir "$i")"
    mkdir -p "$dir"
    if [ ! -f "$dir/genesis.json" ]; then
      cp "$DATA/genesis.json" "$dir/genesis.json"
    fi
  done
}

cmd_start() {
  [ -f "$DATA/genesis.json" ] || cmd_init
  mkdir -p "$LOG_DIR" "$PID_DIR"
  prepare_node_dirs
  for ((i = 0; i < VALIDATORS; i++)); do
    local pid_file="$PID_DIR/node-$i.pid" peers
    if [ -f "$pid_file" ] && kill -0 "$(cat "$pid_file")" 2>/dev/null; then
      echo "validator $i already running (pid $(cat "$pid_file"))"
      continue
    fi
    peers="$(peer_list "$i")"
    echo "starting validator $i: p2p=127.0.0.1:$((BASE_P2P + i)) rpc=127.0.0.1:$((BASE_RPC + i))"
    nohup "$BUN_BIN" run "$ROOT/src/cli/index.ts" node \
      --dir "$(node_dir "$i")" \
      --validator "$DATA/wallets/validator-$i.json" \
      --p2p "$((BASE_P2P + i))" \
      --rpc "$((BASE_RPC + i))" \
      ${peers:+--peers "$peers"} \
      >"$LOG_DIR/node-$i.log" 2>&1 &
    echo $! > "$pid_file"
    if ! wait_ready "$((BASE_RPC + i))"; then
      echo "validator $i did not answer on 127.0.0.1:$((BASE_RPC + i)); last log lines:" >&2
      tail -n 15 "$LOG_DIR/node-$i.log" >&2 || true
    fi
  done
  # Give the nodes a moment to complete the encrypted peer handshakes.
  sleep 1
  echo
  echo "testnet up. Explorer: http://127.0.0.1:$BASE_RPC/"
  echo "logs: bash scripts/testnet.sh logs     stop: bash scripts/testnet.sh stop"
  cmd_status || true
}

cmd_stop() {
  for ((i = 0; i < VALIDATORS; i++)); do
    local pid_file="$PID_DIR/node-$i.pid"
    if [ -f "$pid_file" ]; then
      local pid
      pid="$(cat "$pid_file")"
      if kill -0 "$pid" 2>/dev/null; then
        kill "$pid" 2>/dev/null || true
        echo "stopped validator $i (pid $pid)"
      fi
      rm -f "$pid_file"
    fi
  done
}

cmd_status() {
  local any=0
  for ((i = 0; i < VALIDATORS; i++)); do
    local rpc=$((BASE_RPC + i))
    if out="$("$BUN_BIN" -e "const r=await fetch('http://127.0.0.1:$rpc/api/status',{signal:AbortSignal.timeout(1500)});const s=await r.json();console.log('height='+s.height+' step='+s.step+' round='+s.round+' peers='+s.peers+' mempool='+s.mempool)" 2>/dev/null)"; then
      echo "validator $i (rpc $rpc): $out"
      any=1
    else
      echo "validator $i (rpc $rpc): not responding"
    fi
  done
  [ "$any" -eq 1 ] || echo "no validator is responding. Start them with: bash scripts/testnet.sh start"
}

cmd_logs() {
  [ -d "$LOG_DIR" ] || die "no logs yet (run start first)"
  tail -n 20 -f "$LOG_DIR"/node-*.log
}

cmd_clean() {
  cmd_stop
  if [ -d "$DATA" ]; then
    read -r -p "Delete $DATA (genesis, blocks and validator keys)? [y/N] " reply
    case "$reply" in
      y|Y) rm -rf "$DATA"; echo "deleted $DATA" ;;
      *) echo "kept $DATA" ;;
    esac
  fi
}

case "${1:-help}" in
  init) cmd_init ;;
  start) cmd_start ;;
  stop) cmd_stop ;;
  status) cmd_status ;;
  logs) cmd_logs ;;
  clean) cmd_clean ;;
  *) sed -n '2,40p' "$0" ;;
esac
