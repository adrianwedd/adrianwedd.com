#!/usr/bin/env bash
# Checks in to the Cloudflare watchdog — the body of the "Check in to the
# Cloudflare watchdog" step in monitor-watchdog.yml, moved to a file
# unchanged so the tests can run it. The reasoning for the step's ordering
# and its `if:` stays in the workflow, next to them.
#
# The invariant (#587): A CHECK-IN MUST NEVER ASSERT MORE LIVENESS THAN WAS
# ACTUALLY VERIFIED. The monitor-watchdog check-in is withheld when findings
# existed and were not recorded. A run that deliberately posted no comment
# because the same findings are already on the issue (#875) lost nothing and
# checks in: watchdog-issue.sh reports findings_lost=no for it only after
# reading that recording back.
#
# Env: SOCIAL_WORKER_URL, SOCIAL_CRON_SECRET, FINDING_COUNT, UPPTIME_FRESH,
# FINDINGS_LOST, ISSUE_OUTCOME, GITHUB_RUN_ID.

set +e -u +o pipefail # see the note in watchdog-liveness.sh
if [ -z "${SOCIAL_WORKER_URL:-}" ] || [ -z "${SOCIAL_CRON_SECRET:-}" ]; then
  echo "::warning::SOCIAL_WORKER_URL / SOCIAL_CRON_SECRET unset — cannot check in"
  exit 0
fi

checkin() {
  NAME="$1"; DETAIL="$2"
  CODE=$(curl -s -o /tmp/checkin.json -w '%{http_code}' \
    -X POST "${SOCIAL_WORKER_URL}/api/watchdog/heartbeat" \
    -H "Authorization: Bearer ${SOCIAL_CRON_SECRET}" \
    -H 'Content-Type: application/json' \
    --max-time 30 \
    --data "$(jq -nc --arg n "$NAME" --arg d "$DETAIL" '{name:$n, detail:$d}')")
  echo "check-in ${NAME}: HTTP ${CODE}"
  if [ "$CODE" != "200" ]; then
    cat /tmp/checkin.json 2>/dev/null || true
    # A failed check-in is a warning, not a job failure: the worker
    # will alert on the missing heartbeat by itself, and failing here
    # would just add a second, noisier signal for the same fault.
    echo "::warning::Watchdog check-in for ${NAME} returned HTTP ${CODE}"
  fi
}

# Treat an unset/empty FINDINGS_LOST as LOST when the issue step did
# not succeed. The output is missing precisely when that step died
# before its trap could run — a runner crash, a cancellation, an OOM —
# and in that state nothing can attest the findings were recorded.
# Defaulting the unknown case to "fine" is how a monitor lies.
LOST="${FINDINGS_LOST:-}"
if [ -z "$LOST" ]; then
  if [ "${ISSUE_OUTCOME:-}" = "success" ]; then LOST=no; else LOST=yes; fi
fi

if [ "$LOST" = "yes" ]; then
  # Withheld deliberately. Do NOT "fix" this by checking in anyway.
  echo "::error::Findings were NOT recorded (issue step outcome: ${ISSUE_OUTCOME:-unknown}) — withholding the monitor-watchdog check-in so the Cloudflare cron escalates by email. See the annotations above for the findings themselves."
else
  checkin monitor-watchdog "run ${GITHUB_RUN_ID}: ${FINDING_COUNT:-0} finding(s)"
fi

# Independent of the above on purpose: Upptime freshness is a
# separate fact about a separate pipeline. Suppressing this relay
# because our own issue write failed would email "Upptime has stopped
# checking in" about a healthy Upptime.
if [ "${UPPTIME_FRESH:-no}" = "yes" ]; then
  checkin upptime "relayed by monitor-watchdog run ${GITHUB_RUN_ID}"
else
  # Deliberately withhold the relay so the worker's Cloudflare cron
  # escalates to email. Upptime being dark is the one failure that
  # cannot be reported by anything running on GitHub Actions.
  echo "::warning::Upptime has not run recently — withholding its check-in so the worker escalates by email"
fi
