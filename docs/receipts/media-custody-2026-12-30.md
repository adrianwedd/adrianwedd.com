# Media custody receipt, 30 December 2026

What the loose media files in the repository root are, where their originals are kept, and how that was checked. Nothing was deleted, moved, re-encoded or published.

## The two unidentified files

Both belong to the published essay [Sustainability as Permission to Grow](https://adrianwedd.com/blog/sustainability-as-permission-to-grow/). They are the untouched NotebookLM downloads, saved under the titles NotebookLM gave them.

| File in the root | What it is | SHA-256 |
|---|---|---|
| `Sustainability_as_a_bypass_for_AI_growth.m4a` | Audio overview, 47:29, 256 kbps stereo AAC, 91,704,541 bytes | `e0dad6f589a388508114c38b767aa381ef2fcab8c182cb1ad37a34eee51d0f9b` |
| `The_Expanding_Boundary.mp4` | Video, 6:59, 720p H.264, 63,923,606 bytes | `72a6090c928d87d409b981e2668b0c79b18f673dc8e9849154dddea4878e338a` |

Each is byte-identical to the raw master in the essay's local export folder (`audio-nlm-raw.m4a`, `video-nlm-raw.mp4`). That folder is ignored by Git.

**Neither is the same as the published copy.** The media streams were compared, not only the files:

- The published audio is a 99 kbps mono transcode of this recording. The root file is the better copy.
- The published video is this recording trimmed at 6:56 with the site's closing card added.

So the published copies cannot stand in for these originals.

## The other loose files

| File | What it is | How sure |
|---|---|---|
| `permission-to-grow.png` | The same essay's artwork | Byte-identical to two tracked files: its `hero.jpg` and its social card |
| `Never Talk About Goblins.png` | Lossless source of the published Goblins hero | Judged by eye and title |
| `Undertow Radio_ Unthinkable Things.png` | Lossless source of the Undertow live card | Judged by eye and title |
| `docs/design/undertow-og-concepts/` 04 to 06, and prompts | Undertow card studies rejected on 26 September (#689), kept as evidence | Recorded in #689 |
| `scratch/badge/adrian.json` | A 425-byte badge data file from 16 November | Not media, left alone |
| `2026-12-20-225924-….txt` | A saved session transcript | Not media, left alone |

## Where the originals are kept now

Copies of everything in the two tables that is media, except `permission-to-grow.png` (already tracked here), are in Adrian's encrypted off-machine archive, in a dated folder that the routine backup does not mirror. That matters because the routine backup copies deletions too: a file deleted here would later disappear from it.

The same folder holds the raw masters for *Never Talk About Goblins*, *A Weathervane, Not a Map* and *You Can't Protest if Nobody Is Inconvenienced*. The published audio for the first two is also a reduced copy.

Each of the 14 files was read back from the archive, decrypted and hashed. All 14 match their local originals.

## What follows

- The root copies are redundant and can be deleted whenever Adrian chooses. They have not been.
- Ten published recordings are mono at about 100 kbps, against this repository's rule to serve originals. That is #913.
