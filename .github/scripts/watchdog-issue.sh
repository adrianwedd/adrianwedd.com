#!/usr/bin/env bash
# Records the watchdog's findings on its GitHub issue — the body of the
# "Open / update / close the watchdog issue" step in monitor-watchdog.yml.
#
# It reports CHANGE, not state (#875). The step used to comment "Still
# degraded" on every hourly run while anything stood, so two deploys waiting
# on an approval produced 24 identical comments a day. Now it writes when:
#
#   - there is no open issue yet                      → opens one
#   - the set of findings differs from the last one recorded → "Changed"
#   - nothing changed for REMINDER_HOURS              → "Daily reminder"
#   - it cannot establish what was last recorded      → "Still degraded"
#   - findings reached zero                           → closes the issue
#
# and stays quiet only when the findings are the same set as the last
# recording AND that recording was read back from the issue during this run.
#
# What this does not change: which things are findings. That is decided
# entirely by watchdog-liveness.sh, thresholds included. A waiting approval
# older than STUCK_PENDING_HOURS is still a finding on every run and still
# holds the issue open; only the repeat comment is dropped.
#
# "The same set" is decided on finding KEYS (finding-keys.txt), never on the
# rendered text. The text carries ages and error strings that move every hour
# while the fault stands still; hashing it would call every run a change.
#
# Run from the directory holding findings.txt and finding-keys.txt, with
# GH_TOKEN, HOME_REPO, FINDING_COUNT, GITHUB_RUN_ID and GITHUB_OUTPUT set.
# Writes `findings_lost` and `notified` to $GITHUB_OUTPUT.

set +e -u +o pipefail # accumulator; see the note in watchdog-liveness.sh
TITLE="🐕 Monitoring watchdog: monitoring is degraded"
REMINDER_HOURS="${REMINDER_HOURS:-23}"

# The state marker. Every body this script writes ends with one, listing the
# finding keys it recorded:
#
#   <!-- watchdog-state:v1 key key key -->
#
# The marker's existence on the issue IS the proof of a previous successful
# recording: it is only ever read back from GitHub, never from a cache or an
# artifact, so a write that failed left no marker and cannot be mistaken for
# one that landed. Only markers authored by the Actions bot count. The repo
# is public and anyone can comment on the issue, so an unauthenticated marker
# would let a stranger silence the watchdog by pasting one.
MARK='watchdog-state:v1'
BOT='github-actions[bot]'

# The lookup is NOT a pipeline. With pipefail off, `gh issue list`
# could fail (5xx, rate limit) while jq and head handled the empty
# stream and exited 0 — so EXISTING came back empty and the failure
# was indistinguishable from "no issue open". That silently forks
# both ways: a resolved problem never gets closed, and a live one
# opens a duplicate issue every hour instead of commenting.
#
# --limit too: the default is 30, so once 30 open issues carry the
# `monitoring` label the watchdog's own issue drops out of the lookup
# and the same duplicate-forever path opens up.
LOOKUP_OK=1
if ! ISSUE_JSON=$(gh issue list --repo "$HOME_REPO" --state open \
     --label monitoring --limit 100 --json number,title 2>lookup-err.txt); then
  LOOKUP_OK=0
  EXISTING=""
  echo "::error::Could not list existing watchdog issues — $(head -c 200 lookup-err.txt | tr -d '\n'). Refusing to create or close anything, to avoid duplicating or prematurely resolving."
else
  EXISTING=$(printf '%s' "$ISSUE_JSON" \
    | jq -r --arg t "$TITLE" '.[] | select(.title == $t) | .number' | head -n1)
fi

COUNT="${FINDING_COUNT:-0}"

# Whether real findings failed to reach a human-visible place. This
# is the signal the check-in step withholds on, so it MUST be
# written on every exit path, including the early `exit 1`: an
# unwritten output reads as "" downstream, and "" would be treated as
# "nothing was lost" — checking in normally and re-opening the exact
# hole this closes (#587).
#
# Written by an EXIT trap, exactly once, rather than echoed at each
# site. Emitting the key twice and assuming the later value wins
# would be relying on undocumented duplicate-key behaviour in
# $GITHUB_OUTPUT; the trap needs no such assumption and cannot be
# skipped by an early return.
LOST=no
NOTIFIED=none
lost() { LOST=yes; }
trap 'echo "findings_lost=${LOST}" >> "$GITHUB_OUTPUT"; echo "notified=${NOTIFIED}" >> "$GITHUB_OUTPUT"' EXIT

# A failed lookup must not fall through to "no issue exists".
if [ "$LOOKUP_OK" -eq 0 ]; then
  if [ "${COUNT:-0}" -gt 0 ]; then
    echo "::error::Watchdog found ${COUNT} problem(s) but could not reach the issue API — findings were NOT recorded: $(cat findings.txt 2>/dev/null)"
    lost
  fi
  exit 1
fi

if [ "${COUNT:-0}" -gt 0 ]; then
  # ── What is standing now ───────────────────────────────────────────
  CUR=$(grep . finding-keys.txt 2>/dev/null | sort -u)
  # Keys and findings are written together, one line each. If they are out
  # of step the identities cannot be trusted, and nothing may be suppressed
  # on them.
  KEYS_OK=1
  if [ "$(grep -c . finding-keys.txt 2>/dev/null || echo 0)" != "$COUNT" ] \
     || [ "$(grep -c . findings.txt 2>/dev/null || echo 0)" != "$COUNT" ]; then
    KEYS_OK=0
    echo "::warning::finding-keys.txt is out of step with findings.txt (count ${COUNT}); posting without comparing to the previous state."
  fi
  STATE="<!-- ${MARK} $(printf '%s' "$CUR" | tr '\n' ' ') -->"

  # An approval left waiting is not a failed deployment, and the issue has
  # to say which it is looking at. Nothing has gone wrong yet; what is
  # impaired is deployment liveness, because a waiting run can hold its
  # concurrency group against every later run of the same jobs.
  APPROVALS=$(printf '%s\n' "$CUR" | grep -c '^awaiting-approval|')
  FAULTS=$(( $(printf '%s\n' "$CUR" | grep -c .) - APPROVALS ))
  KIND=""
  if [ "$APPROVALS" -gt 0 ]; then
    KIND="**${APPROVALS} awaiting approval.** Nothing has failed. Each of these runs is waiting for a decision, and while it waits it can hold its concurrency group, so later deployments of the same jobs cannot start. Approving or cancelling it clears the finding."
  fi
  if [ "$FAULTS" -gt 0 ]; then
    KIND="${KIND:+${KIND}

}**${FAULTS} fault(s) in the monitoring itself.** While one stands, the corresponding check is not running, or could not be verified, and its silence means nothing."
  fi

  # The finding text for one key, from the two files written in step.
  text_for() { paste -d '\t' finding-keys.txt findings.txt | awk -F'\t' -v k="$1" '$1 == k { sub(/^[^\t]*\t/, ""); print }'; }

  if [ -z "$EXISTING" ]; then
    BODY=$(printf 'The watchdog found **%s** problem(s) with the monitoring itself.\n\n%s\n\n%s\n\n---\n\nThis issue is updated when the set of findings changes and once a day while it does not, and closes by itself when nothing is left. Opened automatically by `monitor-watchdog.yml` (run %s).\n\n%s\n' \
      "$COUNT" "$(cat findings.txt)" "$KIND" "$GITHUB_RUN_ID" "$STATE")
    # Ensure the label exists, then create WITH it and no unlabeled
    # fallback. An unlabeled issue would be invisible to the
    # --label-scoped lookup above, so the next hourly run would open
    # another one — an unlabeled duplicate every hour, forever.
    gh label create monitoring --repo "$HOME_REPO" \
      --description "Faults in the monitoring itself (watchdog findings)" \
      --color 0E8A16 2>/dev/null || true
    # A silently-failed create is the worst outcome here: the findings
    # vanish, the next hourly run finds no EXISTING issue and tries
    # again, and the only trace is a run that reported success. Fail
    # the step so the run goes red — and mark the findings lost, which
    # withholds the check-in in the next step and escalates by email.
    if ! gh issue create --repo "$HOME_REPO" --title "$TITLE" --body "$BODY" --label monitoring; then
      echo "::error::Could not create the watchdog issue — findings were NOT recorded: $(cat findings.txt)"
      lost
      FAILED=1
    else
      NOTIFIED=opened
    fi
  else
    # ── What was last recorded ───────────────────────────────────────
    # PREV_STATE: known   a bot-authored marker was read back this run
    #             none    the issue was read and carries no such marker
    #             unknown the read failed, or its result could not be used
    #
    # Only `known` can ever suppress a comment. `none` and `unknown` both
    # write, which is what this step did on every run before #875, so a
    # broken read can make it louder but never quieter.
    PREV_STATE=unknown
    PREV=""
    PREV_AT=""
    SINCE=$(jq -rn 'now - 172800 | todate')
    if [ "$KEYS_OK" -eq 1 ] \
       && gh api "repos/${HOME_REPO}/issues/${EXISTING}" > state-issue.json 2>state-err.txt \
       && gh api --paginate "repos/${HOME_REPO}/issues/${EXISTING}/comments?per_page=100&since=${SINCE}" > state-comments.json 2>>state-err.txt; then
      # The newest marker among the issue body and its recent comments, as
      # "<created_at>\t<keys>". --paginate emits one JSON array per page.
      if LAST=$(jq -rs --arg bot "$BOT" --arg re "<!-- ${MARK} (?<k>[^>]*)-->" '
            [ .[] | if type == "array" then .[] else . end
                | select(type == "object" and .user.login == $bot and (.body // "" | test($re)))
                | { t: .created_at, k: (.body | [match($re; "g")] | last | .captures[0].string) } ]
            | sort_by(.t) | last
            | if . == null then "none" else "\(.t)\t\(.k)" end' state-issue.json state-comments.json 2>>state-err.txt) \
         && [ -n "$LAST" ]; then
        if [ "$LAST" = "none" ]; then
          PREV_STATE=none
        else
          PREV_AT="${LAST%%$'\t'*}"
          PREV=$(printf '%s' "${LAST#*$'\t'}" | tr ' ' '\n' | grep . | sort -u)
          AGE_S=$(jq -rn --arg t "$PREV_AT" 'now - ($t | fromdateiso8601) | floor' 2>>state-err.txt)
          case "${AGE_S:-}" in
            ''|*[!0-9-]*) ;; # unusable timestamp: stay unknown
            *) PREV_STATE=known ;;
          esac
        fi
      fi
    fi
    if [ "$PREV_STATE" = "unknown" ] && [ "$KEYS_OK" -eq 1 ]; then
      echo "::warning::Could not establish the previously recorded state of #${EXISTING} — $(head -c 200 state-err.txt 2>/dev/null | tr -d '\n'). Posting the findings in full rather than assuming they are already recorded."
    fi

    # ── Decide ───────────────────────────────────────────────────────
    NEW=""; GONE=""; KEPT="$CUR"
    case "$PREV_STATE" in
      known)
        NEW=$(comm -23 <(printf '%s\n' "$CUR") <(printf '%s\n' "$PREV") | grep .)
        GONE=$(comm -13 <(printf '%s\n' "$CUR") <(printf '%s\n' "$PREV") | grep .)
        KEPT=$(comm -12 <(printf '%s\n' "$CUR") <(printf '%s\n' "$PREV") | grep .)
        if [ -n "$NEW" ] || [ -n "$GONE" ]; then
          ACTION=changed
        elif [ "$AGE_S" -ge $(( REMINDER_HOURS * 3600 )) ]; then
          ACTION=reminder
        else
          ACTION=quiet
        fi ;;
      none) ACTION=first ;;
      *) ACTION=unverified ;;
    esac

    n() { printf '%s\n' "$1" | grep -c .; }
    list() { while IFS= read -r k; do [ -n "$k" ] && text_for "$k"; done <<< "$1"; }
    case "$ACTION" in
      quiet)
        # The one path that writes nothing. It is reached only with the same
        # set of keys as a marker read back from the issue moments ago, so
        # these findings are already recorded there and nothing is lost.
        echo "Unchanged: ${COUNT} finding(s), the same set recorded on #${EXISTING} at ${PREV_AT} ($(( AGE_S / 3600 ))h ago). Not commenting; the next reminder is due at ${REMINDER_HOURS}h."
        ;;
      changed)
        MSG=$(printf 'Changed — **%s** finding(s) now: %s new, %s resolved, %s unchanged.\n' \
          "$COUNT" "$(n "$NEW")" "$(n "$GONE")" "$(n "$KEPT")")
        [ -n "$NEW" ] && MSG="${MSG}

**New**

$(list "$NEW")"
        [ -n "$GONE" ] && MSG="${MSG}

**Resolved** (no longer found)

$(printf '%s\n' "$GONE" | sed 's/^/- `/; s/$/`/')"
        [ -n "$KEPT" ] && MSG="${MSG}

**Still standing**

$(list "$KEPT")"
        ;;
      reminder)
        MSG=$(printf 'Daily reminder — unchanged for %sh: **%s** finding(s).\n\n%s' \
          "$(( AGE_S / 3600 ))" "$COUNT" "$(cat findings.txt)") ;;
      first)
        MSG=$(printf 'Still degraded — **%s** finding(s):\n\n%s\n\nFrom here this issue is updated when the set of findings changes, and once a day while it does not.' \
          "$COUNT" "$(cat findings.txt)") ;;
      *)
        MSG=$(printf 'Still degraded — **%s** finding(s):\n\n%s\n\nThe previously recorded state could not be established, so this is posted in full without comparing.' \
          "$COUNT" "$(cat findings.txt)") ;;
    esac

    if [ "$ACTION" != "quiet" ]; then
      # A marker is only written when the keys can be trusted; without one
      # the next run finds no state and posts in full again.
      [ "$KEYS_OK" -eq 1 ] || STATE=""
      if ! gh issue comment "$EXISTING" --repo "$HOME_REPO" --body "$(printf '%s\n\n%s\n\n_(automated re-check, run %s)_\n\n%s\n' "$MSG" "$KIND" "$GITHUB_RUN_ID" "$STATE")"; then
        echo "::error::Could not comment on watchdog issue #${EXISTING} — findings were NOT recorded: $(cat findings.txt)"
        lost
        FAILED=1
      else
        NOTIFIED="$ACTION"
      fi
    fi
  fi
elif [ -n "$EXISTING" ]; then
  if ! gh issue close "$EXISTING" --repo "$HOME_REPO" \
       --comment "✅ Monitoring healthy again — all watched workflows enabled, running on schedule, and nothing stuck. Auto-closing."; then
    # Benign compared to the above (a stale-open issue is visible, not
    # silent), but still a lie about state, so it goes red too.
    echo "::error::Could not close resolved watchdog issue #${EXISTING}"
    FAILED=1
  else
    NOTIFIED=closed
  fi
fi

exit "${FAILED:-0}"
