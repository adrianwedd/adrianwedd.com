"""Prepare data, frames and media for the One Good Thermometer essay from the private production repo.

  python3 -I scripts/one-good-thermometer/prepare.py --src ~/repos/one-good-thermometer

Writes (committed):  src/data/one-good-thermometer/*.json, src/assets/one-good-thermometer/frames/*,
                     public/one-good-thermometer/{readings.json, film.en.vtt, chapters.vtt, poster.webp, record/*}
Writes (NOT committed, upload to R2 before publishing): public/ogt-media-local/*  + media-manifest.json
Only data that is already public (thermometer.wedd.au's story.json), the film, and the public production
record leave the private repo. Session commands, tool output and subagent reports are never copied."""
import argparse, json, os, re, shutil, subprocess, hashlib
ap = argparse.ArgumentParser(); ap.add_argument('--src', required=True); ap.add_argument('--skip-media', action='store_true'); a = ap.parse_args()
SRC = os.path.expanduser(a.src); SITE = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
FILM = f'{SRC}/film'; MO = f'{FILM}/making-of'
D = f'{SITE}/src/data/one-good-thermometer'; FR = f'{SITE}/src/assets/one-good-thermometer/frames'
P = f'{SITE}/public/one-good-thermometer'; M = f'{SITE}/public/ogt-media-local'
for d in (D, FR, P, f'{P}/record', M): os.makedirs(d, exist_ok=True)
def run(*c): subprocess.run(c, check=True, capture_output=True)
def dump(p, o): json.dump(o, open(p, 'w'), ensure_ascii=False, separators=(',', ':'))

# ---------- redaction (shared with bundle.py)
import importlib.util
os.environ['OGT_SRC'] = SRC
_spec = importlib.util.spec_from_file_location('redact', os.path.join(os.path.dirname(os.path.abspath(__file__)), 'redact.py'))
_r = importlib.util.module_from_spec(_spec); _spec.loader.exec_module(_r); redact = _r.redact
def write_text(path, txt): open(path, 'w').write(redact(txt))

# ---------- readings: exactly the lights the film draws (score.py's own selection)
story = json.load(open(f'{SRC}/site/data/story.json')); s = story['series']
import datetime as dt
d0 = dt.date.fromisoformat(s['start']); e0 = dt.date(1944, 1, 1)
bottle = [[(dt.date.fromisoformat(ds) - e0).days, round(v * 100)] for ds, v in story['record']['bottle'] if ds < s['start']]
moor = [[(d0 + dt.timedelta(days=i) - e0).days, round(v * 100)] for i, v in enumerate(s['t20']) if v is not None]
assert len(bottle) == 739 and len(moor) == 6057, (len(bottle), len(moor))
dump(f'{P}/readings.json', {'epoch': '1944-01-01', 'unit': 'days since epoch, centi-degrees C', 'source': 'thermometer.wedd.au/data/story.json: record.bottle (before the mooring series) and series.t20',
                           'bottle': bottle, 'mooring': moor})

# ---------- the production record (same filter as the public bundle; everything else stays private)
ev = [json.loads(l) for l in open(f'{MO}/sessions/01-fable-main/events.jsonl')]
raw = [json.loads(l) for l in open(f'{MO}/raw/01-fable-main.jsonl')]
full = next(re.search(r'<command-args>(.*)</command-args>', d['content'], re.S).group(1) for d in raw if d.get('type') == 'system' and d.get('subtype') == 'local_command' and '/goal' in d.get('content', ''))
cond = next(d['attachment']['condition'] for d in raw if (d.get('attachment') or {}).get('type') == 'goal_status')
assert full.startswith(cond.strip())
T0 = '2026-12-06T00:25:27'
def tplus(t):
    a = dt.datetime.fromisoformat(t[:19]); b = dt.datetime.fromisoformat(T0)
    m = int((a - b).total_seconds() // 60); return f'{m // 60}:{m % 60:02d}' if m >= 0 else '−'
rec = []; frames = []; files = []; fi = 0
for e in ev:
    k = e['kind']; t = e['t']; base = {'t': t[11:19], 'tp': tplus(t), 'id': 't' + t[11:19].replace(':', '')}
    if k == 'user' and e['text'].startswith('Stop hook feedback'):
        rec.append({**base, 'kind': 'verdict', 'text': redact(e['text'].split(']: ', 1)[-1].strip())})
    elif k == 'assistant_text':
        rec.append({**base, 'kind': 'fable', 'text': redact(e['text'].replace(os.path.expanduser('~'), '~'))})
    elif k == 'compact':
        rec.append({**base, 'kind': 'compact'})
    elif k == 'tool_use':
        i = e['input']; tool = e['tool']
        if tool == 'Write' and '/film/' in i.get('file_path', ''):
            rel = 'film/' + i['file_path'].split('/film/', 1)[1]; fn = f"{t[11:19].replace(':','')}_{rel.replace('/', '_')}.txt"
            write_text(f'{P}/record/{fn}', i['content']); files.append({'t': t[11:19], 'path': rel, 'file': fn, 'bytes': len(i['content'])})
            rec.append({**base, 'kind': 'write', 'path': rel, 'file': fn, 'lines': i['content'].count('\n') + 1})
        elif tool == 'Agent':
            rec.append({**base, 'kind': 'agent', 'text': redact(i.get('description'))})
        elif tool == 'Read' and i.get('file_path', '').lower().endswith(('.png', '.jpg', '.jpeg')):
            rec.append({**base, 'kind': 'look', 'text': os.path.basename(i['file_path'])})
        else:
            rec.append({**base, 'kind': 'tool', 'tool': tool, 'text': redact(i.get('description', ''))})
    elif k == 'tool_result' and e.get('images'):
        for p in e['images']:
            src = re.search(r'\((images/[^)]+)\)', p).group(1); fi += 1
            ext = os.path.splitext(src)[1]; name = f'{fi:02d}-{t[11:19].replace(":","")}{ext}'
            run('magick', f'{MO}/sessions/01-fable-main/{src}', '-strip', f'{FR}/{name}'); frames.append(name)
            for r in reversed(rec):
                if r['kind'] == 'look' and 'frame' not in r: r['frame'] = name; break
# the first script draft lives in a shell heredoc, not a Write; extract only the JSON it wrote
cmd = next(e['input']['command'] for e in ev if e['kind'] == 'tool_use' and e['t'][11:19] == '00:41:26')
v0 = json.loads(cmd.split("<<'E'\n", 1)[1].split('\nE\n', 1)[0])
write_text(f'{P}/record/004126_film_script_narration.json.txt', json.dumps(v0, indent=1, ensure_ascii=False))
for r in rec:
    if r['t'] == '00:41:26': r.update(kind='write', path='film/script/narration.json', file='004126_film_script_narration.json.txt', lines=None)
# final sources the essay quotes
# the final notes and sources as the production left them (Fable's session, plus the captions session's README
# entries), from the commit that preserved them, so later maintenance of the film repository can't change the record
FINAL_REF = 'ed8da58'
for rel in ('tools/score.py', 'script/narration.json', 'PROVENANCE.md', 'README.md'):
    txt = subprocess.run(['git', '-C', SRC, 'show', f'{FINAL_REF}:film/{rel}'], capture_output=True, text=True, check=True).stdout
    write_text(f"{P}/record/final_{rel.replace('/', '_')}.txt", txt)
# ---------- excerpts that the essay's claims rest on. Only these sentences leave the private log.
def between(txt, a_, b_):
    i = txt.index(a_); j = txt.index(b_, i) + len(b_); return txt[i:j]
briefs = {r['timestamp'][11:19]: c['input']['prompt'] for r in raw if r.get('type') == 'assistant'
          for c in r['message']['content'] if c.get('type') == 'tool_use' and c['name'] in ('Agent', 'Task')}
summary = next(r['message']['content'] for r in raw if r.get('isCompactSummary'))
summary = summary if isinstance(summary, str) else ''.join(x.get('text', '') for x in summary)
EXC = {
    '00:25:47': [between(briefs['00:25:47'], '5. Operational constraints', 'Quote the relevant passages.')],
    '00:26:01': [between(briefs['00:26:01'], "I've been told that", 'report their techniques.')],
    '01:08:18': [between(summary, 'Key requirements (from the two /goal texts', 'full intent)'),
                 between(summary, 'Be precise about what you have actually watched', 'evidence of a successful film.')],
}
for r in rec:
    if r['t'] in EXC and r['kind'] in ('agent', 'compact'):
        r['excerpt'] = [redact(x) for x in EXC[r['t']]]
assert sum('excerpt' in r for r in rec) == 3
seen = {}
for r in rec:
    n = seen.get(r['id'], 0); seen[r['id']] = n + 1
    if n: r['id'] += f'-{n + 1}'
for r in rec:
    for k_ in ('text', 'excerpt'):
        v_ = r.get(k_)
        for t_ in (v_ if isinstance(v_, list) else [v_]):
            assert not (t_ and _r.leaks(t_)), (r['id'], _r.leaks(t_))
dump(f'{D}/record.json', rec)

fin = json.load(open(f'{FILM}/script/narration.json')); timing = json.load(open(f'{FILM}/src/timing.json'))
lines0 = {l['id']: l['text'] for sc in v0['scenes'] for l in sc['lines']}
narr = [{'scene': sc['id'], 'name': sc['name'], 'lines': [{'id': l['id'], 'text': l['text'], 'first': lines0.get(l['id']),
        'start': timing['lines'][l['id']]['start'], 'end': timing['lines'][l['id']]['end']} for l in sc['lines']]} for sc in fin['scenes']]
dump(f'{D}/narration.json', narr)
dump(f'{D}/commission.json', {'full': redact(full), 'enforced': redact(cond.strip()), 'cut': redact(full[len(cond.strip()):].strip()), 'full_chars': len(full), 'enforced_chars': len(cond.strip()),
                               'note': 'character counts are of the text as set; square brackets mark redactions made for publication, and a bracketed word need not be the length of the original'})

# ---------- captions, chapters, poster
shutil.copy(f'{FILM}/out/one-good-thermometer.en.positioned.vtt', f'{P}/film.en.vtt')  # cues moved clear of on-screen text (film/tools/captions_position.py)
def ts(x): return f'{int(x // 3600):02d}:{int(x % 3600 // 60):02d}:{x % 60:06.3f}'
ch = ['WEBVTT', ''] + [f"{ts(v['start'])} --> {ts(v['end'])}\n{n}\n" for n, v in zip([s['name'] for s in fin['scenes']], timing['scenes'].values())]
ch.append(f"{ts(timing['credits']['start'])} --> {ts(timing['credits']['end'])}\nCredits\n")
open(f'{P}/chapters.vtt', 'w').write('\n'.join(ch))
WEB = f'{FILM}/out/one-good-thermometer-web.mp4'; PRE = f'{FILM}/build/preview.mp4'
run('ffmpeg', '-y', '-v', 'error', '-ss', '164', '-i', f'{FILM}/build/one-good-thermometer.mp4', '-frames:v', '1', '-vf', 'scale=1600:-2', f'{M}/poster.png')
run('magick', f'{M}/poster.png', '-strip', '-quality', '80', f'{P}/poster.webp'); os.remove(f'{M}/poster.png')

# ---------- media (uploaded to R2 before publication; never committed)
if a.skip_media:
    raise SystemExit('data written; media skipped')
media = {}
run('ffmpeg', '-y', '-v', 'error', '-i', WEB, '-map', '0', '-c', 'copy', '-map_metadata', '-1', '-map_chapters', '-1', '-metadata', 'title=One Good Thermometer', '-movflags', '+faststart', f'{M}/one-good-thermometer.mp4'); media['film'] = 'one-good-thermometer.mp4'
# before/after: the bottle-years mix (b2..b5). Audio stream-copied, no re-encode.
for tag, src in (('before', PRE), ('after', WEB)):
    run('ffmpeg', '-y', '-v', 'error', '-ss', '49.5', '-t', '39', '-i', src, '-vn', '-c:a', 'copy', '-map_metadata', '-1', f'{M}/mix-bottle-years-{tag}.m4a'); media[f'mix_{tag}'] = f'mix-bottle-years-{tag}.m4a'
# the two endings (picture re-encoded for size; audio copied)
for tag, src, t1 in (('first', PRE, 480.5), ('final', WEB, 483.4)):
    run('ffmpeg', '-y', '-v', 'error', '-ss', '451.5', '-to', str(t1), '-i', src, '-vf', 'scale=960:-2,fps=30', '-c:v', 'libx264', '-crf', '30', '-preset', 'slow', '-pix_fmt', 'yuv420p', '-c:a', 'copy', '-map_metadata', '-1', '-movflags', '+faststart', f'{M}/ending-{tag}.mp4'); media[f'ending_{tag}'] = f'ending-{tag}.mp4'
man = {k: {'file': v, 'bytes': os.path.getsize(f'{M}/{v}'), 'sha256': hashlib.sha256(open(f'{M}/{v}', 'rb').read()).hexdigest()} for k, v in media.items()}
dump(f'{D}/media.json', man)
print(json.dumps({'records': len(rec), 'frames': len(frames), 'files': len(files) + 1, 'media': {k: v['bytes'] for k, v in man.items()}}, indent=1))
