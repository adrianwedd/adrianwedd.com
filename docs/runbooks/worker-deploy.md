# Worker deploy runbook

`.github/workflows/worker-deploy.yml` auto-deploys the four registered workers on merge to
`main` (path-filtered), behind an approval gate, with edge verification,
auto-rollback, and a nightly drift check.

## One-time setup (required before first CI deploy)

1. **Create `CLOUDFLARE_API_TOKEN`** — Cloudflare dashboard → My Profile → API
   Tokens → Create Token. Permissions: **Account → Workers Scripts → Edit** and
   **Account → Account Settings → Read**. Add **Zone → Workers Routes → Edit**
   and **Zone → DNS → Edit** only if CI must ever (re)create the `worker-csp`
   route or the `mta-sts` custom domain (all three already exist, so redeploys
   don't need zone scopes).
2. **Create `CLOUDFLARE_API_TOKEN_READONLY`** — same flow, permission
   **Account → Workers Scripts → Read** only.
3. **Add repo secrets** `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN_READONLY`
   (Settings → Secrets and variables → Actions → repository secrets).
4. **Create the `worker-production` environment** (Settings → Environments):
   add **required reviewer = Adrian**, restrict deployment branches to **main**,
   then add `CLOUDFLARE_API_TOKEN` as an
   **environment** secret scoped to it. The environment branch restriction is a
   repository setting; a branch can change its own workflow.

## Flow

- **push to main** touching `worker*/` → `deploy` job pauses for approval →
  approve → deploy + verify at the edge → auto-rollback on failure.
- **nightly** → `drift-check` builds each worker with its own pinned Wrangler and compares the actual live Cloudflare main-module bytes, non-secret bindings, compatibility settings, Durable Object migration tag, observability setting and cron schedules against what `main` would deploy. It fails red on any mismatch or unreadable state.
- **manual** → Actions → Worker Deploy → Run workflow → choose `mode`
  (`deploy` a `target`, or `drift-only` for a read-only check).

## Drift evidence

The deployment message's `gitsha:` remains useful provenance and is printed when available, but it is not the drift oracle. A stamp can be missing, stale or hand-written while live state differs.

The read-only drift check verifies the Cloudflare state it can actually observe. Two blind spots are explicit rather than treated as green:

- secret **values** are not returned by Cloudflare and cannot be compared;
- zone routes and custom domains are not checked because the current read-only token has Workers Script read scope, not Zone Workers Routes read scope.

If route verification becomes necessary, add the minimum read-only zone scope and extend the checker. Do not redeploy an otherwise-correct Worker merely to make bookkeeping green.

`worker-links` is registered alongside social, CSP and MTA-STS. Social, CSP and links use their own local Wrangler installs; package-less MTA-STS deliberately uses the social Worker toolchain.

## What the deploy step guarantees

`scripts/worker-deploy-step.sh` runs as two steps. `test` installs and tests
with no Cloudflare API token or key in its environment (it refuses to start if
it can see one). `deploy` holds the token and fails closed:

- **No rollback target, no deploy.** The live deployment is read once, as one
  snapshot (deployment, version, message). If it cannot be read, or it is a
  traffic split the step could not restore, nothing is deployed.
- **Wrangler's exit code is not trusted either way.** After `wrangler deploy`
  returns, the step polls the live deployment (about 25 seconds at most) and
  acts on what it finds:

  | wrangler exit | live deployment afterwards     | action                              |
  | ------------- | ------------------------------ | ----------------------------------- |
  | 0             | new, stamped with this run     | verify at the edge                  |
  | 0             | same as before                 | fail; nothing was deployed          |
  | 0             | unreadable                     | fail; MANUAL INTERVENTION, unknown  |
  | non-zero      | same as before                 | fail; version unchanged             |
  | non-zero      | new, stamped with this run     | partial deploy; roll back           |
  | non-zero      | unreadable                     | fail; MANUAL INTERVENTION, unknown  |
  | either        | new, not stamped with this run | fail; MANUAL INTERVENTION, not ours |

  "Same as before" and "new" describe the final read. If the final read fails,
  the state is unreadable, whatever an earlier read showed.

- **Rollback requires an owned deployment.** The step checks the observed
  deployment identity again immediately before rollback; an unreadable or
  changed deployment requires manual intervention. The check and rollback are
  not atomic, and manual deploys must not overlap CI deployments.
- **Rollback is confirmed, and keeps the stamp.** After `wrangler rollback`
  returns, zero or not, the step reads the deployment back and reports "rolled
  back" only when the captured version is live in a new deployment; otherwise
  the state is reported unknown. The rollback message carries the restored version's own `gitsha:`,
  so provenance of the restored version is retained.

Scoping the token to one step is defence in depth, not isolation: `wrangler` is
itself an npm dependency installed by the tokenless steps.

## Stale approvals block newer deploys

GitHub evaluates a job's concurrency group before its environment gate. An
unapproved run holds `worker-deploy-<key>`; the next run queues behind it and
cannot be approved; a third replaces the queued one. An unapproved run is
failed by GitHub after 30 days. If a deploy is not going to be approved, cancel
it — the watchdog reports runs left waiting.

## Limitations

- Cloudflare's current rollback semantics restore the selected Worker version
  and apply its routes/domains. Cron schedules remain separate trigger state and
  are not restored or verified by the rollback step. Also, a failed deploy that
  leaves the previous version live may still have changed routes/domains/triggers
  before returning non-zero; "version unchanged" is therefore not "configuration
  unchanged". The live-state drift check verifies schedules afterwards, but zone
  routes remain outside its current read scope.
- Rollback targets the explicit pre-deploy version. If it cannot be confirmed
  live afterwards (a Durable Object migration can block it), the run prints
  "MANUAL INTERVENTION REQUIRED" and the failed version may be live — roll back
  by hand. Only `worker/` has a Durable Object migration. A changed secret does
  not block a rollback in CI: wrangler proceeds without prompting, so the
  restored version runs against the current secrets.
- Edge verification is a liveness and routing probe. Social's unauthenticated
  `/api/health` must answer 200 `{"ok":true}`, which it does without touching
  KV, the Durable Object, email or any platform; token health is owned by
  `social-token-alert.yml`. CSP must answer 200 with a nonce in both the header
  and the body.
- New social and CSP deploys require an exact runtime version ID in
  `X-Worker-Version`, backed by Cloudflare's version metadata binding. The
  response must come from the version read back from the control plane at
  the sampled edge; this is not proof of worldwide propagation. A rollback
  expects the restored version. It also accepts a response with no version,
  because older versions lack the binding, but not one naming another version.
  CSP also checks the www redirect, SVG pass-through and the collector's
  GET rejection. Valid collector POST handling remains a Worker test; no
  synthetic violation is emitted in production.
- The drift check verifies live Worker code/settings/schedules, not git commit counts. It still cannot compare secret values or zone route/custom-domain state with the current token. Those limitations are printed on every run.
