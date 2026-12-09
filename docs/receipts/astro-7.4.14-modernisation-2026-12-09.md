# Astro 7.4.14 modernisation receipt — 2026-12-09

The site was already on Astro 7 (the 6→7 major migration is
[astro7-migration-2026-09-05.md](astro7-migration-2026-09-05.md)). This campaign
brings the Astro stack to current upstream stable and makes CI builds fast.
There is no major-version boundary in it, so there is no migration guide to
apply. The work is a coherent in-major upgrade, a measured output comparison,
and a CI cache.

## Upstream, verified 2026-12-09

- npm `astro` dist-tag `latest` = **7.4.14** (published 2026-12-01). Engines:
  `node >=22.23.4`, `npm >=9.6.5`. Build Node 22.23.4 locally; CI uses
  `node-version: 22` (latest 22.x).
- Release notes for every version in range were read from the GitHub releases
  of `withastro/astro` (astro 7.4.8–7.4.14, mdx 8.1.1–8.1.6, preact 6.1.1–6.1.6,
  markdown-remark 7.3.4–7.3.10, sitemap 3.7.5–3.7.7, rss 4.0.20, check
  0.9.11–0.9.12). All are patch releases.

## Versions

|                                 | before (main a3ffd7aa) | after          |
| ------------------------------- | ---------------------- | -------------- |
| astro                           | 7.4.7                  | 7.4.14         |
| @astrojs/check                  | 0.9.10                 | 0.9.12         |
| @astrojs/markdown-remark        | 7.3.3                  | 7.3.10         |
| @astrojs/mdx                    | 8.1.0                  | 8.1.6          |
| @astrojs/preact                 | 6.1.0                  | 6.1.6          |
| @astrojs/rss                    | 4.0.19                 | 4.0.20         |
| @astrojs/sitemap                | 3.7.4                  | 3.7.7          |
| tailwindcss / @tailwindcss/vite | 4.3.3                  | 4.3.5          |
| eslint-plugin-astro             | 3.2.1                  | 3.2.3          |
| vite (override floor)           | ^8.3.5 → 8.3.5         | ^8.4.0 → 8.4.2 |

**Why the vite override moved.** astro 7.4.14 depends on `vite ^8.4.0`. The
root `overrides.vite: "^8.3.5"` forces every consumer onto one vite, and npm
kept the locked 8.3.5, so Astro would have run on a vite below its declared
range. Dependabot's group PR #862 has exactly this problem (its lockfile has
astro 7.4.14 with vite 8.3.5). The override is load-bearing for the audit gate,
so it was raised to `^8.4.0`, not removed. `npm ls` is clean afterwards (no
invalid or missing), and both `npm audit --audit-level=high --omit=dev` and
`npm@11 audit --include=dev` report 0 vulnerabilities.

**Deliberately not in scope:** preact 11 (major), TypeScript 7 (`@astrojs/check`
peers on `^5 || ^6`), prettier-plugin-astro 1.x (major), pagefind 1.6, sharp
0.35.6 (changes image bytes: review it on its own), satori, Playwright and the
other tooling in #862. None of these is an Astro integration.

## Method

Each side was built from a `git archive` export of the exact commit under
`tmp/` (gitignored), with `PUBLIC_GA_MEASUREMENT_ID=G-TESTE2E0000` as in e2e
CI, on Node 22.23.4 (10-core arm64). The outputs were inventoried (every file,
size and hash; per-page title, canonical, robots, og:image, CSP meta, JSON-LD
types, meta refresh; per-page scripts, modulepreloads, island component URLs,
stylesheets and inline-script count). HTML was compared after normalising
content-hashed asset names. Harness self-test: cold and warm builds of the
same commit compare as 0 changed files.

## Isolation (correction made during QA)

The first comparison builds ran in exports nested inside the repo checkout,
and Tailwind's automatic source detection resolved the enclosing checkout's
git root and `.gitignore`. Its CSS therefore depended on files outside the
project: a `BaseLayout` stylesheet of about 208 KB, including a junk rule
built from bytes of a binary file, against 64,194 B actually served in
production. QA (codex) flagged this. Every export was then given its own
git root, matching a CI checkout, and rebuilt. Isolated main: 63,732 B,
consistent with production (CI also injects the real CV data); isolated PR:
63,793 B (+61 B). The CSS
figures below are from isolated builds. The HTML, feed, sitemap, Pagefind,
image and JS comparisons are not affected by Tailwind's scanning, and they
were re-run on the isolated builds with the same results.

The same QA pass caught a real regression in the first version of this
receipt: it quoted the junk rule's selector literally, and Tailwind treats
any repository text that looks like a class as a class, so publishing the
receipt would have added that rule to the production CSS. The receipt now
describes CSS changes in words. Rule for future receipts: never quote
utility-class syntax in committed Markdown.

## Results

**Reproducibility (baseline).** Cold and warm builds of main are byte-identical
except `/colophon/`'s "Last Built" timestamp, which is intentional.

**Route inventory.** 2,881 files, 849 HTML pages (847 rendered + 2 redirect
pages), identical sets before and after: no route added or removed. Redirects
(`/projects/ticketsmith/`, `/2023/03/paperclip-maximizer/`) unchanged.

**Metadata.** 0 differences across all 849 pages in title, canonical, robots,
og:image, CSP meta, JSON-LD types and meta refresh.

**Rendered HTML.** Two Astro-internal changes appear on every page: the inline
island-hydration runtime is recompiled by the newer bundler (an added
`typeof Symbol` guard), and `astro-island` `uid`s use a new opaque format. With
only those masked, **848 of 849 pages are byte-identical**. The remaining one is
`/colophon/`, which prints dependency versions.

**Feeds, sitemap, search, media.** RSS/podcast feeds, `sitemap-*.xml`, the
Pagefind index, JSON and all 955 optimised images are byte-identical.

**Client JS.** 32 files before and after, 622,006 → 622,299 B (+293 B):
Preact `client.js` +198 (sparse-array prop serialisation fix, preact 6.1.x),
ClientRouter +45, signals +35, Transparency island +15. Every page references
the same scripts, modulepreloads, islands and stylesheets as before.

**CSS.** All changes are Tailwind 4.3.5 compiler output, and each is
equivalent or an upstream fix: empty fallbacks in custom-property references
gain a space; the feature-detection probe in the properties layer tests the
block axis of margin-trim instead of the inline axis; and group-hover rules
are emitted with the group selector wrapping the element selector instead of
the other way round (same elements, same (0,2,0) specificity). Sizes are
under "Isolation" below.

**Visual regression (isolated builds).** I screenshotted 15 representative
pages (home, blog index and a post, projects index and a project, audio index
and an episode, gallery, about, services, contact, search, fixes, now, 404)
full-page in dark and light themes on desktop (1280×900) and mobile (Pixel 5),
for 60 renders per build. External requests were blocked, motion reduced and
animations disabled. Then I pixel-diffed main against the PR: 53 renders are
identical. All 7 others are on two pages (a blog post and a project page) and
cover 211–1,081 px. On inspection, each difference is a single rotating
loading-indicator arc caught at a different angle (one is 44×114 px). Those
two pages also differ by 257–920 px when main is compared with itself. No
visual change from the upgrade.

**Checks on the upgraded tree.** `npm run verify` passes (astro check: 0 errors,
0 warnings, 16 hints vs 17 before; content validation; build; test-site;
internal links; OG). Unit tests 186/186, lint clean. Full Playwright suite
(both projects, smoke + nightly-only specs): 52 passed / 10 skipped, identical
to baseline.

## Build time and where CI spends it

| local, 10 cores             | before 7.4.7 | after 7.4.14 |
| --------------------------- | ------------ | ------------ |
| cold build (no image cache) | 129.5 s      | 122.7 s      |
| CPU time, cold              | 1,003 s      | 1,009 s      |
| peak RSS, cold              | 2.29 GB      | 2.09 GB      |
| image cache only (CI-like)  | n/a          | 8.0 s        |
| warm (full `.astro` cache)  | 7.5 s        | n/a          |

Phases of a cold build: content sync ~1 s, Vite ~3 s, rendering 847 routes
2–3 s, **optimising 955 images 118 s (91%)**, Pagefind 0.4 s.

In CI the PR gate's long pole is the `smoke` job's `npm run build` (790 s on
#857's run). The `build` job in deploy.yml repeats the same build (391 s). Both
re-encode every image because neither persists Astro's image cache
(`node_modules/.astro/assets`).

**Change:** both jobs now restore that directory with `actions/cache`, after
`npm ci` (which deletes `node_modules`), keyed on the lockfile hash plus the
commit SHA, restoring the newest entry for the same lockfile. Consequences:

- A build with the cache restored produced output byte-identical to a cold
  build (0 changed files).
- Any dependency change gets a new lockfile hash, hence a cold, fully
  re-encoded build, so an Astro or sharp change is always really exercised.
- Only the image cache is persisted. The content-layer data store is rebuilt
  every run, so stale content cannot be restored into a deploy.
- Branch-scoped caches can't flow from a PR into `main`.

CI timings on this PR (`npm run build` step; whole jobs went from ~14 min cold to
70 s and 69 s warm):

| run                                       | deploy.yml `build` | e2e.yml `smoke` |
| ----------------------------------------- | ------------------ | --------------- |
| #857 (main, before)                       | 391 s              | 790 s           |
| 683d6699, cold (new lockfile, cache miss) | 778 s              | 787 s           |
| dc5b9515, same lockfile (cache restored)  | 7 s                | 13 s            |

## Incremental static builds: investigated, not adopted

Astro 7.2+ has `experimental.incrementalBuild`: routes that return a `cacheKey`
from `getStaticPaths()` can skip re-rendering when the key and their module
graph hash are unchanged. Measured here, rendering is 2–3 s of a build, so the
most it could save is about 3 s. Getting that would mean adding cache keys to
every dynamic route and persisting a manifest and the previous `dist/` in CI.
Many pages here (tag indexes, homepage, related posts, series navigation)
render from _other_ entries, so a per-page key is an easy way to publish stale
pages. The image cache delivers the speed-up without an experimental flag, so
incremental builds stay off. Revisit only if render time (not image time)
becomes material.
