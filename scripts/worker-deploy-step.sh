#!/usr/bin/env bash
# One worker's deploy lifecycle, in two phases run as separate workflow steps:
#
#   test    install → test. Runs WITHOUT the Cloudflare token: install scripts
#           and the test dependency graph have no business reading a production
#           deploy credential, so this phase refuses to start if it can see one.
#   deploy  capture-prev → deploy → confirm the control plane → verify at the
#           edge → rollback-to-explicit-version.
#
# The deploy phase fails closed. It will not deploy without a rollback target,
# and it never takes wrangler's exit code as the truth about production: after
# `wrangler deploy` returns — zero or not — it asks Cloudflare what is live.
set -euo pipefail

PHASE="${1:-}"

if [ "$PHASE" = "test" ]; then
  if [ -n "${CLOUDFLARE_API_TOKEN:-}" ]; then
    echo "::error::test phase must not run with CLOUDFLARE_API_TOKEN in its environment — scope the token to the deploy step"
    exit 1
  fi
  cd "$WORKER_DIR"
  if [ -f package.json ]; then
    npm ci
    case "$WORKER_KEY" in
      social) npm test ;;
      csp) npm test && npx tsc --noEmit ;;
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

cd "$WORKER_DIR"

current_version() { node "$DEPLOYMENTS" current-version; }
current_message() { node "$DEPLOYMENTS" message; }

# Capture the currently-live version BEFORE deploying, so rollback targets the
# exact known-good version rather than wrangler's default heuristic. No target,
# no deploy: a transient API or auth failure here must not turn into a deploy
# that cannot be undone. (A brand-new worker's first deploy is done by hand.)
if ! PREV_VERSION="$(current_version)" || [ -z "$PREV_VERSION" ]; then
  echo "::error::could not determine the live version of ${WORKER_NAME}; refusing to deploy without a rollback target. Nothing was deployed."
  exit 1
fi
if ! PREV_MESSAGE="$(current_message)"; then
  echo "::error::could not read the live deployment message of ${WORKER_NAME}; refusing to deploy. Nothing was deployed."
  exit 1
fi
# The stamp the drift check reads. A rollback restores this version, so it must
# restore this stamp too — otherwise every auto-rollback reads as "unstamped".
PREV_STAMP="$(printf '%s' "$PREV_MESSAGE" | grep -oE 'gitsha:[0-9a-f]{7,40}' | head -n1 || true)"
echo "previous version for ${WORKER_NAME}: ${PREV_VERSION} (${PREV_STAMP:-unstamped})"

rollback_and_exit() {
  # Stamp first: the drift check takes the first gitsha: in the message. The
  # failed sha is abbreviated and unprefixed so it can never be read as the stamp.
  local msg="auto-rollback from ${GIT_SHA:0:12}"
  if [ -n "$PREV_STAMP" ]; then
    msg="${PREV_STAMP} (${msg})"
  fi
  # --yes is belt-and-suspenders; in CI wrangler already auto-confirms (ci-info
  # detects CI). Rolling back to an explicit version id, not the default heuristic.
  if "${WRANGLER[@]}" rollback "$PREV_VERSION" --yes --message "$msg"; then
    echo "rolled ${WORKER_NAME} back to ${PREV_VERSION}; re-verifying (probe retries internally)"
    "${VERIFY[@]}" "$WORKER_KEY" \
      || echo "::error::post-rollback verify still failing for ${WORKER_NAME}"
    exit 1
  fi
  echo "::error::MANUAL INTERVENTION REQUIRED for ${WORKER_NAME}: rollback to ${PREV_VERSION} failed. A Durable Object migration or a changed secret can block rollback. Failed version gitsha:${GIT_SHA} is live — roll back by hand."
  exit 1
}

echo "::group::deploy ${WORKER_NAME}"
DEPLOY_RC=0
"${WRANGLER[@]}" deploy --message "gitsha:${GIT_SHA}" || DEPLOY_RC=$?
echo "::endgroup::"

# Whatever wrangler said, ask Cloudflare what is live now.
if ! NOW_VERSION="$(current_version)" || [ -z "$NOW_VERSION" ] || ! NOW_MESSAGE="$(current_message)"; then
  echo "::error::MANUAL INTERVENTION REQUIRED for ${WORKER_NAME}: wrangler deploy exited ${DEPLOY_RC} and the live deployment could not be read afterwards. Production state is UNKNOWN; the pre-deploy version was ${PREV_VERSION}."
  exit 1
fi

if [ "$DEPLOY_RC" -ne 0 ]; then
  if [ "$NOW_VERSION" = "$PREV_VERSION" ]; then
    echo "::error::wrangler deploy failed (exit ${DEPLOY_RC}) for ${WORKER_NAME}; the live version is still ${PREV_VERSION} — production unchanged."
    exit 1
  fi
  # The upload went live and a later step (trigger, route, migration) failed.
  echo "::error::wrangler deploy exited ${DEPLOY_RC} for ${WORKER_NAME} but version ${NOW_VERSION} is live — partial deploy, rolling back"
  rollback_and_exit
fi

# Exit 0 is a claim, not evidence: the control plane must show this run's stamp.
case "$NOW_MESSAGE" in
  *"gitsha:${GIT_SHA}"*) ;;
  *)
    echo "::error::MANUAL INTERVENTION REQUIRED for ${WORKER_NAME}: wrangler deploy exited 0 but the live deployment (version ${NOW_VERSION}) is stamped '${NOW_MESSAGE}', not gitsha:${GIT_SHA}. Not rolling back a deployment this run cannot prove it made."
    exit 1
    ;;
esac

if "${VERIFY[@]}" "$WORKER_KEY"; then
  echo "verification passed for ${WORKER_NAME} (version ${NOW_VERSION})"
  exit 0
fi

echo "::error::verification failed for ${WORKER_NAME} — attempting rollback"
rollback_and_exit
