#!/usr/bin/env bash
#
# scripts/deploy_worker_personal.sh
#
# Deploy the phpoc staging Worker to your PERSONAL Cloudflare account / R2 bucket
# without persisting any credentials locally.
#
# `npx wrangler login` saves an OAuth token to ~/.wrangler (on disk). This script
# skips that entirely: it prompts for credentials on the TTY (secrets are hidden,
# never echoed) and passes them to wrangler as environment variables scoped to the
# single subprocess. Nothing is written to disk or shell history on your machine.
#
# Cloudflare still stores server-side only what it must:
#   - the PHPOC_API_KEY secret (via `wrangler secret put`, which is the whole point
#     of a secret — it lives in Cloudflare's encrypted store, not in any repo file)
#   - the deployed Worker itself (and its R2 deploy state)
#
# Usage:
#   scripts/deploy_worker_personal.sh                 # API-token auth + set secret + deploy
#   scripts/deploy_worker_personal.sh --auth key      # global API key + email auth
#   scripts/deploy_worker_personal.sh --secret-only   # only (re)set the app secret
#   scripts/deploy_worker_personal.sh --deploy-only   # only deploy (skip secret prompt)
#   scripts/deploy_worker_personal.sh --config PATH   # override the wrangler config
#
# Requirements:
#   - Node + worker deps installed:  cd worker && npm install
#   - A Cloudflare API token (Dashboard → My Profile → API Tokens) with
#     "Workers Scripts: Edit" + "Account R2 Storage: Edit", OR a global API key + email.
#   - worker/wrangler.personal.toml filled in (bucket_name + account_id) — see that file.

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CONFIG="$REPO_ROOT/worker/wrangler.personal.toml"
AUTH_METHOD="token"
DO_SECRET=1
DO_DEPLOY=1

usage() {
	cat <<'EOF'
Usage: scripts/deploy_worker_personal.sh [options]

Deploy the phpoc staging Worker to your personal Cloudflare account/R2 bucket
without persisting credentials locally (no ~/.wrangler token, no shell history).

Options:
  --auth token|key   Cloudflare auth: "token" (API token, default) or "key"
                     (global API key + email).
  --config PATH      Wrangler config to deploy (default: worker/wrangler.personal.toml).
  --secret-only      Only set the PHPOC_API_KEY secret; skip deploy.
  --deploy-only      Only deploy; skip the secret prompt.
  -h, --help         Show this help.
EOF
}

# Prompt for a value, hidden (no echo), and store it in the named variable.
read_secret() {
	local var="$1" prompt="$2" val
	read -rsp "$prompt: " val
	printf '\n' >&2
	printf -v "$var" '%s' "$val"
}

# ── Parse args ──────────────────────────────────────────────────────────────
while [[ $# -gt 0 ]]; do
	case "$1" in
		--auth)
			AUTH_METHOD="$2"
			shift 2
			;;
		--config|-c)
			CONFIG="$2"
			shift 2
			;;
		--secret-only)
			DO_DEPLOY=0
			shift
			;;
		--deploy-only)
			DO_SECRET=0
			shift
			;;
		-h|--help)
			usage
			exit 0
			;;
		*)
			echo "error: unknown option: $1" >&2
			usage
			exit 2
			;;
	esac
done

# ── Preflight ───────────────────────────────────────────────────────────────
if [[ ! -f "$CONFIG" ]]; then
	echo "error: wrangler config not found: $CONFIG" >&2
	exit 1
fi
if grep -q "REPLACE_WITH_" "$CONFIG"; then
	echo "warning: $CONFIG still has placeholders (REPLACE_WITH_*)." >&2
	echo "         Fill in bucket_name (and account_id) before deploying." >&2
fi
if [[ ! -d "$REPO_ROOT/worker/node_modules" ]]; then
	echo "error: worker deps not installed. Run: cd worker && npm install" >&2
	exit 1
fi

# ── Cloudflare account auth (ephemeral env vars only) ───────────────────────
AUTH_ENV=()
if [[ "$AUTH_METHOD" == "key" ]]; then
	read -rp "Cloudflare email: " CF_EMAIL
	read_secret CF_KEY "Cloudflare global API key"
	AUTH_ENV=(CLOUDFLARE_API_KEY="$CF_KEY" CLOUDFLARE_EMAIL="$CF_EMAIL")
else
	read_secret CF_TOKEN "Cloudflare API token"
	AUTH_ENV=(CLOUDFLARE_API_TOKEN="$CF_TOKEN")
fi

read -rp "Cloudflare account ID (Enter to skip if token is single-account): " CF_ACCOUNT
if [[ -n "$CF_ACCOUNT" ]]; then
	AUTH_ENV+=(CLOUDFLARE_ACCOUNT_ID="$CF_ACCOUNT")
fi

# ── Worker app secret (fail-closed requires it) ─────────────────────────────
if [[ "$DO_SECRET" == 1 ]]; then
	read_secret APP_KEY "PHPOC_API_KEY (app secret — what clients send as X-Api-Key)"
	read_secret APP_KEY_CONFIRM "Confirm PHPOC_API_KEY"
	if [[ "$APP_KEY" != "$APP_KEY_CONFIRM" ]]; then
		echo "error: PHPOC_API_KEY values did not match — nothing was changed." >&2
		exit 1
	fi
	if [[ -z "$APP_KEY" ]]; then
		echo "error: PHPOC_API_KEY must not be empty (the Worker fails closed without it)." >&2
		exit 1
	fi
fi

# ── Run wrangler (credentials live only for these subprocesses) ─────────────
cd "$REPO_ROOT/worker"

if [[ "$DO_SECRET" == 1 ]]; then
	# Pipe the secret via stdin (never on argv, never in `ps` output).
	printf '%s\n' "$APP_KEY" | env "${AUTH_ENV[@]}" npx wrangler secret put PHPOC_API_KEY -c "$CONFIG"
	echo "✔ PHPOC_API_KEY secret stored (Cloudflare-side)."
fi

if [[ "$DO_DEPLOY" == 1 ]]; then
	env "${AUTH_ENV[@]}" npx wrangler deploy -c "$CONFIG"
	echo "✔ Deployed."
fi

echo "Done. No credentials were written to disk or shell history locally."
