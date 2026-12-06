# One Good Thermometer: essay, film and production record

- Essay: `src/content/blog/one-good-thermometer.mdx`. The original essay is recoverable with
  `git show d9f68193:src/content/blog/one-good-thermometer.md`. The URL is unchanged.
- Record: `src/pages/blog/one-good-thermometer/record.astro` → `/blog/one-good-thermometer/record/`
- Components: `src/components/one-good-thermometer/*`, island `src/components/islands/OgtSonification.tsx`
- Generated data and assets: `prepare.py` writes everything under `src/data/one-good-thermometer/`,
  `src/assets/one-good-thermometer/frames/`, `public/one-good-thermometer/` and the git-ignored
  `public/ogt-media-local/`. `bundle.py` writes the evidence bundle and `src/data/one-good-thermometer/bundle.json`.

## Regenerate

Both scripts need the film's source repository (private), which holds the session log and the redaction rules
(`film/making-of/redact-rules.json`). The rules are kept there because a public list of replacements would undo them.

```sh
python3 -I scripts/one-good-thermometer/prepare.py --src <film repo>               # data, media, frames
python3 -I scripts/one-good-thermometer/prepare.py --src <film repo> --skip-media  # data only
python3 -I scripts/one-good-thermometer/bundle.py  --src <film repo> --version 1.6 --date 2026-12-07
```

`prepare.py` asserts the reading counts (739 bottles, 6,057 mooring days) and that no redacted term survives in the
record. `bundle.py` builds a deterministic zip (fixed timestamps, sorted entries) and runs the same check on every
text file in it.

## Review locally

```sh
PUBLIC_OGT_MEDIA_BASE=/ogt-media-local npm run build && npx astro preview
```

## Media

`upload.sh` puts the five media files and the bundle on R2 under `one-good-thermometer/` and verifies each on the CDN
(status, byte ranges, SHA-256 against the local file). It never overwrites an object with different content: a changed
file needs a new name, which is why the bundle carries a version. Without `PUBLIC_OGT_MEDIA_BASE`, the build points at
the CDN.
