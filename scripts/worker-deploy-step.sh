#!/usr/bin/env bash
# One worker's deploy lifecycle, in two phases run as separate workflow steps:
#
#   test    install → test. Runs WITHOUT the Cloudflare token: install scripts
#           and the test dependency graph have no business reading a production
#           deploy credential, so this phase refuses to start if it can see one.
#   deploy  capture-prev → deploy → confirm the control plane → verify at the
#           edge → rollback-to-explicit-version → confirm the rollback.
#
# The deploy phase fails closed. It will not deploy without a rollback target,
# and it never takes wrangler's exit code as the truth about production: after
# `wrangler deploy` or `wrangler rollback` returns — zero or not — it asks
# Cloudflare what is live.
#
# Cloudflare rollback restores the selected worker version and reapplies its
# routes/domains. Cron schedules are separate trigger state: this script does
# not capture or restore them, so the live-state drift check remains the backstop.
set -euo pipefail

PHASE="${1:-}"

if [ "$PHASE" = "test" ]; then
  if [ -n "${CLOUDFLARE_API_TOKEN:-}${CLOUDFLARE_API_KEY:-}" ]; then
    echo "::error::test phase must not run with CLOUDFLARE_API_TOKEN or CLOUDFLARE_API_KEY in its environment — scope the credential to the deploy step"
    exit 1
  fi
  cd "$WORKER_DIR"
  if [ -f package.json ]; then
    npm ci
    case "$WORKER_KEY" in
      social) npm test ;;
      csp|links) npm test && npx tsc --noEmit ;;
      *) ;; # a future worker with a package.json but no known test command
    esac
  fi
  exit 0
fi

if [ "$PHASE" != "deploy" ]; then
  echo "usage: worker-deploy-step.sh <test|deploy>" >&2
  exit 2
fi

# Deliberately unquoted: the default is two words.
# shellcheck disable=SC2206
WRANGLER=(${WRANGLER_BIN:-npx wrangler})
DEPLOYMENTS="${GITHUB_WORKSPACE}/scripts/wrangler-deployments.mjs"
# VERIFY_CMD exists so the unit spec can drive this script without the network.
if [ -n "${VERIFY_CMD:-}" ]; then
  # shellcheck disable=SC2206
  VERIFY=($VERIFY_CMD)
else
  VERIFY=(node "${GITHUB_WORKSPACE}/scripts/verify-worker.mjs")
fi

# A stamp that is empty or malformed would make the "is the live deployment
# ours" test below match things it should not.
if ! [[ "${GIT_SHA:-}" =~ ^[0-9a-f]{40}$ ]]; then
  echo "::error::GIT_SHA must be a full 40-character commit sha; refusing to deploy. Nothing was deployed."
  exit 1
fi

# How long to wait for the control plane to show a change we just made. A read
# straight after a write may still return the previous deployment.
READBACK_ATTEMPTS="${READBACK_ATTEMPTS:-6}"
READBACK_DELAY="${READBACK_DELAY:-5}"

cd "$WORKER_DIR"

SNAP_DEPLOYMENT=""
SNAP_VERSION=""
SNAP_MESSAGE=""

# One listing → deployment id, version id and message together. Leaves SNAP_*
# untouched and returns non-zero if the state cannot be read (API failure, or a
# traffic split, which this script cannot restore and so will not act on).
read_snapshot() {
  local out d="" v="" m=""
  out="$(node "$DEPLOYMENTS" snapshot)" || return 1
  {
    IFS= read -r d || true
    IFS= read -r v || true
    IFS= read -r m || true
  } <<<"$out"
  if [ -z "$d" ] || [ -z "$v" ]; then
    return 1
  fi
  SNAP_DEPLOYMENT="$d"
  SNAP_VERSION="$v"
  SNAP_MESSAGE="$m"
}

# Poll until the newest deployment is no longer $1, or attempts run out.
# The return value describes the LAST read, not the best one: 0 means the final
# read succeeded and SNAP_* are current (possibly still $1); 1 means the final
# read failed, so nothing is known about what is live now — an earlier read
# that still showed $1 proves nothing once a later one cannot be made.
await_new_deployment() {
  local from="$1" i got=1
  for ((i = 1; i <= READBACK_ATTEMPTS; i++)); do
    if read_snapshot; then
      got=0
      if [ "$SNAP_DEPLOYMENT" != "$from" ]; then
        return 0
      fi
    else
      got=1
    fi
    if [ "$i" -lt "$READBACK_ATTEMPTS" ]; then
      sleep "$READBACK_DELAY"
    fi
  done
  return "$got"
}

# Poll until a deployment newer than the pre-deploy one serves PREV_VERSION.
await_rollback() {
  local i
  for ((i = 1; i <= READBACK_ATTEMPTS; i++)); do
    if read_snapshot && [ "$SNAP_VERSION" = "$PREV_VERSION" ] && [ "$SNAP_DEPLOYMENT" != "$PREV_DEPLOYMENT" ]; then
      return 0
    fi
    if [ "$i" -lt "$READBACK_ATTEMPTS" ]; then
      sleep "$READBACK_DELAY"
    fi
  done
  return 1
}

# Capture what is live BEFORE deploying, so rollback targets the exact
# known-good version rather than wrangler's default heuristic. No target, no
# deploy: a transient API or auth failure here must not turn into a deploy that
# cannot be undone. (A brand-new worker's first deploy is done by hand.)
if ! read_snapshot; then
  echo "::error::could not determine the live deployment of ${WORKER_NAME} (unreadable, or a traffic split); refusing to deploy without a rollback target. Nothing was deployed."
  exit 1
fi
PREV_DEPLOYMENT="$SNAP_DEPLOYMENT"
PREV_VERSION="$SNAP_VERSION"
# The stamp the drift check reads. A rollback restores this version, so it must
# restore this stamp too — otherwise every auto-rollback reads as "unstamped".
PREV_STAMP="$(printf '%s' "$SNAP_MESSAGE" | grep -oE 'gitsha:[0-9a-f]{7,40}' | head -n1 || true)"
echo "previous version for ${WORKER_NAME}: ${PREV_VERSION} (${PREV_STAMP:-unstamped})"

# Probe the edge. Only the social and CSP Workers report their version; the
# others are checked for liveness alone.
verify() { # expected version [--legacy]
  case "$WORKER_KEY" in
    social|csp) "${VERIFY[@]}" "$WORKER_KEY" "$@" ;;
    *) "${VERIFY[@]}" "$WORKER_KEY" ;;
  esac
}

rollback_and_exit() {
  # A probe can take time. Recheck ownership immediately before rollback so
  # a known concurrent/manual deploy is not overwritten. This is not atomic
  # with the rollback API; operators must still avoid concurrent manual deploys.
  if ! read_snapshot || [ "$SNAP_DEPLOYMENT" != "$NEW_DEPLOYMENT" ] || [ "$SNAP_VERSION" != "$NEW_VERSION" ] || [[ "$SNAP_MESSAGE" != *"gitsha:${GIT_SHA}"* ]]; then
    echo "::error::MANUAL INTERVENTION REQUIRED for ${WORKER_NAME}: live deployment changed or could not be read before rollback. Not rolling back without evidence of ownership."
    exit 1
  fi
  # Stamp first: the drift check takes the first gitsha: in the message. The
  # failed sha is abbreviated and unprefixed so it can never be read as the stamp.
  local msg="auto-rollback from ${GIT_SHA:0:12}"
  if [ -n "$PREV_STAMP" ]; then
    msg="${PREV_STAMP} (${msg})"
  fi
  # Rolling back to an explicit version id, not the default heuristic. --yes is
  # inert in wrangler 4.171; what prevents a prompt is that CI is non-interactive
  # (which also means a changed secret does not stop the rollback: wrangler
  # proceeds, and the restored version runs against the current secrets).
  local rc=0
  "${WRANGLER[@]}" rollback "$PREV_VERSION" --yes --message "$msg" || rc=$?
  # Same rule as for deploy: the exit code is a claim. Read the result back.
  if ! await_rollback; then
    echo "::error::MANUAL INTERVENTION REQUIRED for ${WORKER_NAME}: wrangler rollback exited ${rc} and Cloudflare does not show ${PREV_VERSION} live in a new deployment. Production state is UNKNOWN — the deploy of gitsha:${GIT_SHA} may be live. A Durable Object migration can block rollback. Roll back by hand."
    exit 1
  fi
  if [ "$rc" -ne 0 ]; then
    echo "::warning::wrangler rollback exited ${rc} for ${WORKER_NAME}, but the restored version is live"
  fi
  echo "rolled ${WORKER_NAME} back to ${PREV_VERSION}, confirmed live; re-verifying (probe retries internally)"
  echo "::warning::Cloudflare rollback reapplies the worker version plus routes/domains, but cron schedules are separate trigger state and were not restored or checked here."
  verify "$PREV_VERSION" --legacy \
    || echo "::error::post-rollback verify still failing for ${WORKER_NAME}"
  exit 1
}

echo "::group::deploy ${WORKER_NAME}"
DEPLOY_RC=0
"${WRANGLER[@]}" deploy --message "gitsha:${GIT_SHA}" || DEPLOY_RC=$?
echo "::endgroup::"

# Whatever wrangler said, ask Cloudflare what is live now.
if ! await_new_deployment "$PREV_DEPLOYMENT"; then
  # An unreadable control plane cannot establish ownership, even after a
  # non-zero exit. A precautionary rollback might overwrite a manual deploy.
  echo "::error::MANUAL INTERVENTION REQUIRED for ${WORKER_NAME}: wrangler deploy exited ${DEPLOY_RC} but the live deployment could not be read afterwards. Production state is UNKNOWN; the pre-deploy version was ${PREV_VERSION}. Not rolling back without evidence of ownership."
  exit 1
fi

if [ "$SNAP_DEPLOYMENT" = "$PREV_DEPLOYMENT" ]; then
  if [ "$DEPLOY_RC" -ne 0 ]; then
    echo "::error::wrangler deploy failed (exit ${DEPLOY_RC}) for ${WORKER_NAME}; the live version is still ${PREV_VERSION}. The version did not change; routes, custom domains and triggers are applied separately and were not checked."
  else
    echo "::error::wrangler deploy exited 0 for ${WORKER_NAME} but no new deployment appeared; the live version is still ${PREV_VERSION}."
  fi
  exit 1
fi

# A new deployment is live. It is this run's only if it carries this run's
# stamp — and only then is it this run's to verify or to roll back.
case "$SNAP_MESSAGE" in
  *"gitsha:${GIT_SHA}"*) ;;
  *)
    echo "::error::MANUAL INTERVENTION REQUIRED for ${WORKER_NAME}: wrangler deploy exited ${DEPLOY_RC} and the live deployment (version ${SNAP_VERSION}) is stamped '${SNAP_MESSAGE}', not gitsha:${GIT_SHA}. Not rolling back a deployment this run cannot prove it made."
    exit 1
    ;;
esac
NEW_VERSION="$SNAP_VERSION"
NEW_DEPLOYMENT="$SNAP_DEPLOYMENT"

if [ "$DEPLOY_RC" -ne 0 ]; then
  # The upload went live and something after it failed (trigger, route,
  # migration) — or wrangler failed for an unrelated reason. Either way the
  # deploy did not complete as a whole, so it does not stay.
  echo "::error::wrangler deploy exited ${DEPLOY_RC} for ${WORKER_NAME} but version ${NEW_VERSION} is live — treating it as a partial deploy, rolling back"
  rollback_and_exit
fi

if verify "$NEW_VERSION"; then
  echo "verification passed for ${WORKER_NAME} (version ${NEW_VERSION})"
  exit 0
fi

echo "::error::verification failed for ${WORKER_NAME} — attempting rollback"
rollback_and_exit
