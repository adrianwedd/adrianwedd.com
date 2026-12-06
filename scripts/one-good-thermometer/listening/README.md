# Post-publication Agy listening tests

Run on 7 December 2026 with Agy's configured default, Gemini 3.8 Flash:

```sh
agy --dangerously-skip-permissions --print-timeout 900s -p '<prompt>'
```

No model override was supplied. These are agent observations, not human judgements or ground truth.

## Blind mix comparison

The mapping was withheld from Agy.

| Blind file     | Published source              | SHA-256                                                            |
| -------------- | ----------------------------- | ------------------------------------------------------------------ |
| `sample-a.m4a` | `mix-bottle-years-after.m4a`  | `2c450998c3ce0a53c5bebe45440b899b0f2773a19984410d8492178ddddf3af9` |
| `sample-b.m4a` | `mix-bottle-years-before.m4a` | `cdaa549b5c21fbca0874421359bfaf1d1d10c9c6823e382a680fe8ac6c039013` |

Prompt: listen directly and completely to the two neutral files; do not inspect provenance, repository history,
source, reports, measurements, transcripts or metadata; report intelligibility, masking, defects and listening effort
with timestamps; compare the mixes; disclose any inability to hear and uncertainty. Raw output:
`agy-mix-report.md`.

## Whole-film audio QA

Input: published `one-good-thermometer.mp4`, SHA-256
`5b368a3f557d8483ec9ca0ae6414a4e45efa95f90bbd1f0303d069b6c8aa24e3`.

Prompt: listen to the complete experienced audio without repository, transcript, subtitle, waveform, spectrogram,
metadata or essay access; report timestamped intelligibility, prosody, pacing, musical coherence, masking, defects and
possible remix work; separate observations from interpretations; do not judge whether the film is good or
extraordinary. Raw output: `agy-full-audio-report.md`.

## Blind structural listen

Input: the same published film.

Prompt: from audio alone, identify changes of sonic character and the narrated ideas that appear to motivate them;
separate audible data/story relationships from generic underscoring; name uncertain sections and evidence needed to
test the interpretation; do not make a quality verdict. Raw output: `agy-structure-report.md`.

## Adjudication

The mix report preferred the first mix, although Fable's metric and an independent reconstruction measured
substantially greater voice-over-music clearance in the final mix. Clearance is not perceptual preference, and both
agents' conclusions remain claims with different evidence.

The whole-film pass supplied two bounded polish candidates and found no material defect. The structural pass
recovered several intended audio/story relationships without code or transcript access, but extended its timeline to
8:45 although the film ends at 8:18. Together the reports establish that direct model listening could provide useful
additional evidence, not that Agy was an authority or that one listen should control the mix.
