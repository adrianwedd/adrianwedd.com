# One Good Thermometer — the film

A short science film (8 minutes 20 seconds, 1920×1080, 30 fps, stereo) made from the research and data behind
<https://thermometer.wedd.au>. Everything here lives in `film/`; nothing in `site/` or `research/` was changed.

The film has one visual rule, stated on screen in the first minute: **every point of light is one value
read from the reviewed data export.** Lines, sheets and ladders are things somebody computed or drew.
Colour appears only when a judgement is applied (pink: above a threshold; amber: computed, or kept by mistake).
The soundtrack follows the same rule: each note is one reading, pitched by its temperature.

## Build

```
cd film
npm install                      # playwright-core only; uses a Chromium already in the Playwright cache
tools/make.sh preview            # half size, 15 fps, a few minutes  -> build/preview.mp4
tools/make.sh final              # 1920x1080, 30 fps                 -> build/one-good-thermometer.mp4
```

`make.sh` needs `ffmpeg`, `node`, and the repository's `.venv` (numpy, scipy) for the score.
A frame is a pure function of time (`window.film.renderAt(t)`), so any frame can be re-rendered alone:

```
node tools/render.mjs --stills 164,301.5 --out build/stills
```

## Sources, in the order they are used

| File | What it is |
|---|---|
| `script/narration.json` | The narration, line by line, with the pauses before each line. The picture is conformed to it. |
| `tools/narrate.py` | Synthesises three takes per line with a local Afterwords server (see PROVENANCE.md). |
| `tools/select_takes.py`, `tools/trim_takes.py` | Transcribe every take, reject any that lose or change words, pick one, measure silences → `audio/selected.json`. |
| `tools/build_timing.py` | Lays the chosen takes on a timeline → `src/timing.json`. |
| `src/world.js`, `src/layers.js` | Geometry built from `site/data/story.json`, `site/data/coast.json`, `src/data/gridded_filled.json`. |
| `src/timeline.js` | The edit: cameras, reveals, captions, all keyed to narration line ids. |
| `src/post.js` | Bloom, grade, grain (seeded by frame number). |
| `tools/score.py` | The soundtrack, synthesised from the same data and the same reveal curves the picture uses. |
| `tools/render.mjs` | Headless Chromium frame capture, piped to ffmpeg. |
| `tools/export_film_data.py` | The one extra data extract (which cells of the gridded product hold a value). |
| `tools/captions.py` | Captions from `script/captions.json` (narration written for reading), timed by word timestamps on the selected takes → `out/*.en.srt`, `out/*.en.vtt`. Run with the mlx_whisper interpreter, like `select_takes.py`. |
| `tools/audio_report.py`, `tools/line_sheet.py` | Review tools: level and band balance over time; the frame under every narration line. |
| `tools/motion_report.py`, `tools/masking_report.py`, `tools/voice_stats.py`, `tools/site_overlap.py` | More review tools: narration wording shared with the site; frame-to-frame change over every frame; voice level over music per line; pitch and level of takes. |

To change a line: edit `script/narration.json`, run `tools/narrate.py` (only changed lines are re-synthesised),
then `select_takes.py`, `trim_takes.py`, and `make.sh`; edit the line's entry in `script/captions.json` and run `captions.py`
(it refuses to run if the two scripts' line ids disagree). `audio/takes/` holds every take, uncompressed.

See `PROVENANCE.md` for where each claim, number and asset comes from, and for what was and was not checked.

## Outputs (not tracked in git)

| File | What |
|---|---|
| `build/one-good-thermometer.mp4` | Master from `make.sh final`: x264 crf 15, about 7.7 GB. The film grain makes it heavy; the full render took about an hour on this machine. |
| `out/one-good-thermometer.mp4` | Delivery copy re-encoded from the master at crf 20, about 4.1 GB. |
| `out/one-good-thermometer-web.mp4` | Sharing copy at crf 29, about 50 MB. Grain is mostly smoothed away; text and data remain legible. |
| `out/one-good-thermometer.en.srt` | English captions for YouTube (upload as a subtitle file; 107 captions, 5 of them sound descriptions). `.en.vtt` is the same for a web `<track>`. |

Audio in all three is the same AAC track (48 kHz stereo, −16 LUFS integrated). `build/mix.wav` is the uncompressed mix.
