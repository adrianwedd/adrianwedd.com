"""Build the downloadable evidence bundle for the One Good Thermometer essay.

  python3 -I scripts/one-good-thermometer/bundle.py --src ~/repos/one-good-thermometer --version 1.0

Run after prepare.py. Everything in the bundle is already on the site (the record page and its files) or is the
method behind a claim. The zip is deterministic (fixed timestamps, sorted entries), so a version's SHA-256 is stable.
Writes public/ogt-media-local/one-good-thermometer-evidence-v<version>.zip (upload to R2 with the other media) and
src/data/one-good-thermometer/bundle.json (version, size and hash, shown on the page).
"""
import argparse, hashlib, json, os, re, zipfile

ap = argparse.ArgumentParser()
ap.add_argument('--src', required=True)
ap.add_argument('--version', required=True)
ap.add_argument('--date', default='2026-12-06')
a = ap.parse_args()
SRC = os.path.expanduser(a.src)
SITE = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
HERE = os.path.dirname(os.path.abspath(__file__))
D = f'{SITE}/src/data/one-good-thermometer'
P = f'{SITE}/public/one-good-thermometer'
FR = f'{SITE}/src/assets/one-good-thermometer/frames'
name = f'one-good-thermometer-evidence-v{a.version}'
OUT = f'{SITE}/public/ogt-media-local/{name}.zip'

import importlib.util
os.environ['OGT_SRC'] = SRC
spec = importlib.util.spec_from_file_location('prep_redact', f'{HERE}/redact.py')
red = importlib.util.module_from_spec(spec); spec.loader.exec_module(red)

files = {}  # path in zip -> bytes
def add(path, data):
    files[f'{name}/{path}'] = data if isinstance(data, bytes) else data.encode()

for f in ('record.json', 'commission.json', 'narration.json', 'media.json'):
    add(f'data/{f}', open(f'{D}/{f}', 'rb').read())
add('data/readings.json', open(f'{P}/readings.json', 'rb').read())
for f in sorted(os.listdir(f'{P}/record')):
    add(f'record/{f}', open(f'{P}/record/{f}', 'rb').read())
for f in sorted(os.listdir(FR)):
    add(f'frames/{f}', open(f'{FR}/{f}', 'rb').read())
add('captions/film.en.vtt', open(f'{P}/film.en.vtt', 'rb').read())
add('captions/chapters.vtt', open(f'{P}/chapters.vtt', 'rb').read())
MO = f'{SRC}/film/making-of'
add('acoustics/verify_masking.py', red.redact(open(f'{MO}/tools/verify_masking.py').read()))
add('acoustics/verify_masking.out.txt', red.redact(open(f'{MO}/verify_masking.out.txt').read()))
add('acoustics/masking_report.py', red.redact(open(f'{SRC}/film/tools/masking_report.py').read()))
add('CLAIMS.md', open(f'{HERE}/bundle/CLAIMS.md', 'rb').read())
for f in sorted(os.listdir(f'{HERE}/listening')):
    add(f'listening/{f}', open(f'{HERE}/listening/{f}', 'rb').read())

rec = json.load(open(f'{D}/record.json'))
readme = f"""# One Good Thermometer: production evidence, v{a.version} ({a.date})

The evidence behind the essay at https://adrianwedd.com/blog/one-good-thermometer/ and its production record at
https://adrianwedd.com/blog/one-good-thermometer/record/. The film was made on 6 December 2026 by Claude (Fable 5.2)
in one Claude Code session, from 00:25 to 04:14 UTC.

## About this bundle

This is a selection from the production record, sanitised for publication. It is not the raw session log.

- **Selected.** Everything here is something the essay relies on, or the method behind one of its measurements. The
  raw logs, shell commands and their output, the scouting agents' reports, the audio stems and the private sources
  were left out; the list below says why.
- **Sanitised.** Text quoted from the session has been edited in exactly one way: some names and paths are replaced
  with a bracketed placeholder (see Redactions). Media files have had their embedded metadata removed.
- **Checksummed.** `SHA256SUMS` lets you confirm that the files you have are the files this version contained, and the
  essay prints the SHA-256 of the zip. That establishes integrity: nothing changed after packaging. It does not
  establish completeness (that nothing relevant was left out) or authenticity (that the record is what happened). For
  those, the record's internal consistency, the excerpts from withheld material, and `CLAIMS.md`'s note of the
  strength of each claim are what there is.

## Contents

- `CLAIMS.md`: each claim the essay makes about the making of the film, where to check it, and how strong the
  evidence is (in this bundle; in the private log; a measurement; an inference).
- `data/record.json`: the main session, {len(rec)} entries: every message Fable wrote, all 18 verdicts from the goal's
  evaluator, a one-line description of each other tool call, the files it created with its file-writing tool as first
  written, each image it looked at, and three short excerpts from withheld material that the essay's claims rest on.
- `data/commission.json`: the commission as set (4,300 characters) and as enforced (2,781).
- `data/narration.json`: the script as filmed, with each line's first draft and its time in the film.
- `data/readings.json`: the 6,796 readings the film draws (from thermometer.wedd.au's published data).
- `data/media.json`: size and SHA-256 of each published media file.
- `record/`: files as Fable first wrote them with its file-writing tool, and the final script, score, README and
  provenance notes. The final README includes caption entries added afterwards by a separate Claude session.
- `frames/`: the 25 images Fable inspected, in order (file names give the order and UTC time).
- `captions/`: the film's captions (made afterwards by a separate Claude session, then positioned clear of the
  film's on-screen text) and chapters.
- `acoustics/`: Fable's voice-over-music measurement, and an independent re-measurement with its output.
- `listening/`: three post-publication blind Agy/Gemini listening reports, their exact prompts, input hashes and adjudication limits.
- `SHA256SUMS`: a hash of every file above.

## Omitted

| Left out | Why |
| --- | --- |
| Raw session logs (JSONL) | They name private machines, paths, other projects and account details throughout. |
| Shell commands and their output | As above; each call is described in one line in `record.json` instead. |
| The two scouting agents' reports (127 tool calls) | They survey private machines and other projects. |
| Files created by shell commands rather than the file-writing tool (about 17, including `score.py`) | Their first versions exist only inside shell commands; their final versions are in `record/` where the essay relies on them. |
| Audio stems and the full-resolution masters | Very large; the published film and the two comparison clips are on the CDN with their hashes in `data/media.json`. |
| Fable's reasoning | Stored encrypted by the service; not available to the author or in the log. |
| The evaluator's input and reasoning | Not recorded in the session log. |

## Redactions

Machine names, private paths, a port number and references to private notes are replaced, always in square
brackets: for example `[shared] GPU`, `[second machine]`, `[private repository]`, `[a local port]`, `[notes]`, `[...]`.
Nothing else in the quoted text is changed. A bracketed word need not be the length of the original, and character
counts in `commission.json` are of the original text.

## Versions

- v1.0 (2026-12-06): first release.
- v1.1 (2026-12-07): times also given in AEDT; claims about the "other Fable filmmakers" search and the author's side added.
- v1.2 (2026-12-07): corrected the review-status claim to distinguish the author's review from independent external review.
- v1.3 (2026-12-07): added the pre-existing Agy/Gemini native-audio listening capability and corrected the stopping claim.
- v1.4 (2026-12-07): same capability correction, with the claims table normalised after pre-publication QA.
- v1.5 (2026-12-07): added three blind Agy listening tests and their disagreement with the mix-clearance metric.
- v1.6 (2026-12-07): same listening evidence, with raw report Markdown normalised after pre-publication QA.
"""
add('README.md', readme)
sums = ''.join(f'{hashlib.sha256(v).hexdigest()}  {k.split("/", 1)[1]}\n' for k, v in sorted(files.items()))
add('SHA256SUMS', sums)

# private-term guard: nothing the redaction removes may survive anywhere in the bundle
for k, v in files.items():
    if k.endswith(('.json', '.txt', '.md', '.py', '.vtt', 'SHA256SUMS')):
        hit = red.leaks(v.decode('utf-8', 'ignore'))
        assert not hit, (k, hit)

os.makedirs(os.path.dirname(OUT), exist_ok=True)
with zipfile.ZipFile(OUT, 'w', zipfile.ZIP_DEFLATED, compresslevel=9) as z:
    for k in sorted(files):
        zi = zipfile.ZipInfo(k, date_time=(2026, 12, 6, 0, 0, 0))
        zi.compress_type = zipfile.ZIP_DEFLATED
        zi.external_attr = 0o644 << 16
        z.writestr(zi, files[k])
blob = open(OUT, 'rb').read()
meta = {'version': a.version, 'date': a.date, 'file': f'{name}.zip', 'bytes': len(blob),
        'sha256': hashlib.sha256(blob).hexdigest(), 'entries': len(files)}
json.dump(meta, open(f'{D}/bundle.json', 'w'), indent=1)
print(json.dumps(meta, indent=1))
