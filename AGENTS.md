# AGENTS.md

Personal website for Adrian Wedd. Astro 7 (static) on GitHub Pages. Dark-first design, botanical earth-tone palette.

## Stack

- **Framework:** Astro 7, TypeScript strict
- **Styling:** Tailwind CSS 4 via `@theme` block in `src/styles/global.css` (no `tailwind.config.*`)
- **Islands:** Preact in `src/components/islands/` (client-hydrated)
- **Content:** Astro Content Collections — blog, projects, gallery, audio (`src/content/`)
- **Search:** Pagefind (WASM, indexed at build)
- **Hosting:** GitHub Pages (fully static)
- **DNS/Proxy:** Cloudflare
- **Media CDN:** Cloudflare R2 at `cdn.adrianwedd.com` (audio/video); infographics in git
- **CSP Worker:** `worker-csp/` — per-request nonce injection + strict CSP header. Route: `adrianwedd.com/*`
- **Social Worker:** `worker/` — multi-platform social posting (Facebook, Instagram, Bluesky, X) at `social.adrianwedd.com`. Atomic cron locking via `CronLock` Durable Object.
- **Booking API:** `~/repos/book-api/` — Google Calendar slots at `api.book.adrianwedd.com`

## Commands

```bash
npm run dev            # dev server (localhost:4321)
npm run build          # production build + Pagefind index
npm run lint           # ESLint
npm run format         # Prettier
node scripts/validate-content.js  # validate frontmatter
cd worker-csp && npm test         # CSP worker tests
cd worker && npm test             # social worker tests
```

## Critical conventions

- **Never use Tailwind `dark:` prefix** — theming via CSS custom properties (`:root` dark, `.light` light)
- **Slug utility** — always use `slug()` from `src/lib/utils.ts` for hrefs from collection IDs (strips `.md`, `-post`)
- **Images** — always `<Picture>` from `astro:assets` for local images; raw `<img>` blocked by CI
- **Consent-first** — no tracking before consent; use `dns-prefetch` not `preconnect` for analytics origins
- **Permanent URLs** — never rename a published content file
- **No numbered section headings** — headings are plain titles (`## 1. The machine agreed too much` reads as a list item and leaks the number into the TOC). Enumerate in prose if the order matters
- **View Transitions scripts** — use `is:inline`, sentinel on `documentElement.dataset`, event delegation on `document`
- **No additional worktrees or checkouts** — work within the existing repository. Preserve unrelated changes, use ordinary Git operations, and resolve conflicts explicitly.
- **Scratch Git indexes** — scope `GIT_INDEX_FILE` to one command or a subshell; persistent shells carry exports across calls. The `reference-transaction` hook refuses to move `HEAD` while it points at another index (#905). Git only runs the untracked copy in `.git/hooks`, so in a fresh clone, or after the tracked file changes, install it and prove it is live:

  ```bash
  install -m 755 scripts/git-hooks/reference-transaction "$(git rev-parse --git-path hooks)/"
  GIT_INDEX_FILE=/dev/null git update-ref ORIG_HEAD HEAD   # must print "refused"
  ```

  A refused merge, pull or commit changes no files. A refused switch has already changed files, because Git offers no earlier hook; the message gives the command that puts them back. `reset --hard`, `cherry-pick`, `rebase` and `checkout -B` have also written files by then, with no safe command to print: check `git status` before repeating them. `switch -c` leaves its new branch behind. Switches need Git 2.46 or later. The hook does not see `core.hooksPath` overrides or tools that bypass Git's hooks, and it does not repair an index that is already stale. Check that separately, with the export removed: `env -u GIT_INDEX_FILE git diff --cached --stat`.
- **No repository `var/`** — a static site has no runtime state. Temporary artifacts go in the ignored `tmp/` and are deleted when the task ends; durable work is committed normally; decisions and evidence go on the owning GitHub issue. `npm run check` fails if `var/` exists. A directory that genuinely holds state needs an owner, a size bound and a reaper — if you cannot name all three, do not create it.

## Definition of done

Merged and deployed is the middle of the job. Also bring this checkout up to date without overwriting local work, and confirm there are no unintended modifications, abandoned branches or lost content.

## Content schema highlights

- **blog/projects:** `notebookAssets` (audioUrl, videoUrl, infographic, mindmap, quiz, flashcards, dataTable, slides); `audioDuration` is top-level, not in notebookAssets
- **audio:** `audioUrl` required; `relatedProject`/`relatedPost` for cross-linking
- **gallery:** `images[]` with `{src, alt, caption?}`; `coverImage` separate

## CI gates

1. Content validation (descriptions ≤160 chars, required fields)
2. Dep audit
3. Build size (`dist/_astro/` ≤100MB, JS chunks warn >150KB)
4. No raw `<img>` on local paths
5. Lychee link check

## Gotchas

- Collection IDs include file extension — always strip with `slug()`
- Light accent is `#8a5e42` (umber) for WCAG AA on warm cream
- `src/data/base-cv.json` is gitignored — synced from `adrianwedd/cv` at build time
- `worker-csp/` deploys separately (`cd worker-csp && npx wrangler deploy`); CSP policy is in `worker-csp/src/csp.ts`
