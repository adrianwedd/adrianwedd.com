# Branch audit receipt, 30 December 2026

Which branches can go, which must stay, and the evidence for each. **No branch listed here has been deleted.** That is Adrian's decision.

There were 73 local branches at the time: `main`, 7 belonging to pull requests then open or to their testing, and the 65 below.

## Recommendation

- **Delete 54 local branches now** (groups 1 to 5), and `dep/715` once #889 is merged.
- **Keep 10.** Five of those exist nowhere else on GitHub.
- **Remote:** 37 branches are the exact head of a merged pull request and can go. So can six closed ones whose work landed another way.

Use `git branch -D`, because Git does not recognise squash merges and `-d` will refuse most of these.

## Safe to delete

| Group | Evidence | Branches |
|---|---|---|
| 1. Exact head of a merged pull request (26) | The branch commit is the commit GitHub merged | `codex/csp-sharp` #694, `codex/facebook` #690, `codex/pr673`, `codex/pr675`, `codex/pr682`, `codex/social-deploy-fix` #692, `dep/734`, `dep/735`, `draft/homesick-for-the-future` #767, `draft/the-groove-isnt-in-the-notes` #731, `feat/undertow-live-player` #794, `feat/undertow-playback-matrix` #795, `fix/695-dnssec-validation` #696, `fix/visitor-journeys-777` #780, `ops/youtube-monitor` #832, `rb/702`, `rb/703`, `rb/711`, `rb/726`, `rb/727`, `rb/728`, `rb/729`, `rb/737`, `rb/739`, `rb/743`, `work/professional-positioning-20261204` #840 |
| 2. Already in `main` (4) | Ancestor of `main` | `feature/one-good-thermometer-revamp`, `fix/afterwords-public-count-20261204`, `fix/one-good-thermometer-ears`, `studio-20261102/main` |
| 3. Earlier state of a merged pull request (3) | Ancestor of the merged head | `chore/astro-7.4.14` #866, `codex/og-migration` #691, `codex/queue-health` #693 |
| 4. Nothing left to merge (9) | Merging into today's `main` produces an identical tree. For `deps/worker-csp-vitest5`, the patches match #863 | `content/undertow-hero-live-card`, `fix/dark-muted-contrast-847`, `fix/worker-wrangler-dev`, `og/undertow-live-card`, `test/watchdog-upptime-errtext`, `preserve/local-integration-before-pr779`, `dep/728`, `rb/707`, `deps/worker-csp-vitest5` |
| 5. Superseded dependency work (12) | Local copies of Dependabot bumps that `main` has since passed, and the first attempt (#878) at what #883 merged | `dep/702`, `dep/709`, `dep/710`, `dep/711`, `dep/712`, `dep/714`, `dep/729`, `dep/736`, `dep/738`, `dep/739`, `rb/709`, `deps/audit-exceptions-gate` |

`preserve/local-integration-before-pr779` was named to be kept. Its content is all on `main`, so it is safe, but look at it first if the name meant something else.

## Keep

| Branch | Why |
|---|---|
| `studio-20261102/wt/t_550913d1` | Substantial work that is on no remote. This repository is public, so do not push it |
| `preserve/site-content-before-campaign-cleanup` | Only copy of Undertow card studies 01 to 03. Local only |
| `preserve/main-local-docs-20261104` | A README note that never reached `main`. Local only |
| `review/pr731-adversarial-final` | Review record. Local only |
| `edit/homesick-tighten` | Four lines differ from the published essay. Local only |
| `archive/auto-drafts-2026-backlog` | Archive, never merged. Also on GitHub |
| `chore/notebooklm-button-config` | Unmerged. Also on GitHub |
| `docs/f3-assertion-discipline-amendment` | Unmerged. Also on GitHub |
| `draft/unpublished-sept-2026` | Unpublished drafts. Also on GitHub |
| `wip/page-og-cards` | Unmerged. Also on GitHub |

The five local-only branches were also saved as a Git bundle in Adrian's encrypted off-machine archive. The bundle was read back and its hash matched. Restoring from it needs this repository, because it stores only the commits that `main` lacks.

## Remote branches

- **Can go:** the 37 that are the exact head of a merged pull request, and the heads of these closed ones: #750, #761 (replaced by #888), #762 (replaced by #890), #764 (landed as #829), #782 (landed as #818), #878 (landed as #883).
- **Keep:** `content/auto-drafts`, which the weekly content job writes to, and the five unmerged branches above.

To regenerate the list of merged ones:

```bash
gh pr list --state merged --limit 1000 --json number,headRefName,headRefOid
git ls-remote --heads origin
```

## How it was checked

This clone is shallow, so `git branch --merged` and ancestry checks give false negatives for older branches, and squash merges hide the rest. Each branch was therefore compared with every pull request's recorded head commit first, then by ancestry, then by test-merging it into `main` and comparing trees. Anything that still differed was read.
