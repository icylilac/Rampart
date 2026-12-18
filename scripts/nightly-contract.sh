#!/usr/bin/env bash
# Deploys a fresh ramp-receipts contract on Stellar testnet for the nightly run,
# from the WASM already installed for Rampart's testnet contract, so the run
# needs no Rust toolchain and no stored key. The new admin is also the attester.
#
#   eval "$(bash scripts/nightly-contract.sh)"     # sets RECEIPTS_CONTRACT_ID and RECEIPTS_ATTESTER_SECRET
#
# In GitHub Actions it masks the secret and writes both to $GITHUB_ENV instead.
# Needs the Stellar CLI. SOURCE_CONTRACT overrides the contract whose code is reused.
set -euo pipefail

SOURCE_CONTRACT="${SOURCE_CONTRACT:-CDJK4Y5OLDZJE566HEYRVGBXT4E56EQC2VT6ZP25436M2BX2YRVWKUYT}"
KEY="rampart-nightly-$(date +%s)"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

stellar keys generate "$KEY" --network testnet --fund >&2
ADMIN="$(stellar keys address "$KEY")"
SECRET="$(stellar keys secret "$KEY")"

stellar contract fetch --id "$SOURCE_CONTRACT" --network testnet --out-file "$WORK/ramp_receipts.wasm" >&2
# Uploading code that is already installed only restores it if archived, and returns its hash.
WASM_HASH="$(stellar contract upload --wasm "$WORK/ramp_receipts.wasm" --source "$KEY" --network testnet)"
CONTRACT="$(stellar contract deploy --wasm-hash "$WASM_HASH" --source "$KEY" --network testnet -- --admin "$ADMIN")"
stellar contract invoke --id "$CONTRACT" --source "$KEY" --network testnet -- add_attester --attester "$ADMIN" >&2
echo "Deployed ramp-receipts $CONTRACT (WASM $WASM_HASH), admin and attester $ADMIN" >&2

if [ -n "${GITHUB_ENV:-}" ]; then
  echo "::add-mask::$SECRET"
  { echo "RECEIPTS_CONTRACT_ID=$CONTRACT"; echo "RECEIPTS_ATTESTER_SECRET=$SECRET"; } >> "$GITHUB_ENV"
else
  echo "export RECEIPTS_CONTRACT_ID=$CONTRACT"
  echo "export RECEIPTS_ATTESTER_SECRET=$SECRET"
fi
