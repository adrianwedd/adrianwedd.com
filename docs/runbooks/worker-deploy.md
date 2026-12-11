# Worker deploy runbook

`.github/workflows/worker-deploy.yml` auto-deploys the three workers on merge to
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
   add **required reviewer = Adrian**, then add `CLOUDFLARE_API_TOKEN` as an
   **environment** secret scoped to it.

## Flow

- **push to main** touching `worker*/` → `deploy` job pauses for approval →
  approve → deploy + verify at the edge → auto-rollback on failure.
- **nightly** → `drift-check` compares each deployed worker's stamped `gitsha:`
  against `main` and fails red on divergence.
- **manual** → Actions → Worker Deploy → Run workflow → choose `mode`
  (`deploy` a `target`, or `drift-only` for a read-only check).

## First run: seed deployment stamps

Because the three workers were last deployed manually (deployment messages lack `gitsha:` stamps), the first nightly drift check will report every worker as DRIFT / "unstamped" until each has been deployed once through CI. Seed the stamps after merge+setup by running:

**Actions → Worker Deploy → Run workflow → `target: all`, `mode: deploy`** (approve each worker when prompted).

After these three deployments complete, future drift reports will accurately flag real divergence.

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
  | non-zero      | unreadable                     | roll back as a precaution           |
  | either        | new, not stamped with this run | fail; MANUAL INTERVENTION, not ours |

  "Same as before" and "new" describe the final read. If the final read fails,
  the state is unreadable, whatever an earlier read showed.

- **Rollback is confirmed, and keeps the stamp.** After `wrangler rollback`
  returns, zero or not, the step reads the deployment back and reports "rolled
  back" only when the captured version is live in a new deployment; otherwise
  the state is reported unknown. The rollback message carries the restored version's own `gitsha:`,
  so the drift check still knows what is live.

Scoping the token to one step is defence in depth, not isolation: `wrangler` is
itself an npm dependency installed by the tokenless steps.

## Stale approvals block newer deploys

GitHub evaluates a job's concurrency group before its environment gate. An
unapproved run holds `worker-deploy-<key>`; the next run queues behind it and
cannot be approved; a third replaces the queued one. An unapproved run is
failed by GitHub after 30 days. If a deploy is not going to be approved, cancel
it — the watchdog reports runs left waiting.

## Limitations

- Rollback restores the worker **version** only. Routes, custom domains and
  cron triggers are applied by `wrangler deploy` outside the version; a deploy
  that changed them in `wrangler.toml` and then failed leaves them changed. The
  step warns on every rollback and neither captures nor checks them. "Version
  unchanged" after a failed deploy says nothing about them either.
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
- The probe cannot tell the new version from the previous one still answering
  at an edge location. The control-plane stamp check covers "did this run's
  version become the live deployment"; nothing covers "is every edge serving it".
- The drift check counts commits that touch a worker's directory since its
  stamped deploy. It alarms on test-only and dev-dependency commits, and cannot
  see dashboard edits, secret changes, or a hand-stamped manual deploy.
