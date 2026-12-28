# Edit file format (`*.edit.json`)

An edit file describes how to cut, zoom and caption one source video.
`videoartifex plan` writes a first draft; you (or Claude) adjust it; `videoartifex
render` turns it into an MP4.

**All times are seconds in the source video.** Change the cuts and the
zooms and captions still line up, because the renderer maps everything onto
the output timeline for you.

```json
{
  "version": 1,
  "input": "demo.mp4",
  "keep": [
    { "start": 0.0, "end": 12.4 },
    { "start": 13.9, "end": 41.2 }
  ],
  "zooms": [
    { "start": 5.0, "end": 9.5, "x": 0.72, "y": 0.18, "scale": 2.0 }
  ],
  "captions": { "transcript": "demo.transcript.json" }
}
```

## Fields

| Field | Required | Meaning |
|---|---|---|
| `version` | yes | Always `1`. |
| `input` | yes | Source video, relative to the edit file. |
| `keep` | no | Source ranges to keep, ascending and non-overlapping. Everything else is cut. Omit to keep the whole video. |
| `zooms` | no | Zoom-ins, see below. |
| `captions` | no | Burned-in captions, see below. `false` or omitted = none. |
| `audio` | no | Volume, even loudness, and moving the sound against the picture, see below. |
| `focus` | no | What stays in view when the output is filled, see `fit` below. |
| `output` | no | Output settings, see below. |

### `keep`

`[{ "start": 0, "end": 12.4 }, ...]`. To cut a section, end one range where
the cut starts and start the next where it ends. Boundaries snap to the
nearest frame. Ranges that touch are merged.

### `zooms`

| Field | Default | Meaning |
|---|---|---|
| `start`, `end` | required | When the zoom happens (source time). Zooming in and out both happen inside this window. |
| `x`, `y` | required | Point to zoom toward, as a fraction of the frame: `0,0` is top left, `1,1` bottom right. |
| `scale` | required | Magnification, `1`–`4`. `1.5`–`2.2` reads well for screen recordings. |
| `ease` | `0.4` | Seconds spent zooming in, and again zooming out. |

Zooms must not overlap. Near the edges the crop is clamped to stay inside the
frame, so `x: 0.95` zooms into the right edge without showing black.

A zoom that spans a cut stays one continuous zoom in the output. Parts of a
zoom that fall entirely in cut sections are dropped.

### `captions`

| Field | Default | Meaning |
|---|---|---|
| `transcript` | required | Transcript JSON (see below), relative to the edit file. |
| `maxWords` | `4` | Words per caption. |
| `maxChars` | `28` | Characters per caption. |
| `position` | `"bottom"` | `bottom`, `middle` or `top`. |
| `size` | `0.055` | Font size as a fraction of the output height. |
| `font` | `"Arial"` | Any installed font. A similar font is used if it's missing. |
| `color` | `"#FFFFFF"` | Text color. |
| `highlight` | `"#FFD400"` | Color of the word being spoken. Make it equal to `color` to turn it off. |
| `uppercase` | `false` | |

Captions break at sentence ends and at pauses longer than 0.6 s. Words whose
middle falls in a cut section are dropped.

### `audio`

| Field | Default | Meaning |
|---|---|---|
| `offset` | `0` | Seconds the sound is moved, by less than the length of the video. Positive plays it later, negative earlier. For recordings where voice and lips don't match. If `audio` is all an edit changes and the video is H.264, the export copies the picture without encoding it again. |
| `volume` | `1` | `0` to `4`. `0.5` is half as loud, `2` twice, `0` silent. Above `1`, peaks are held back so that they don't distort. |
| `normalize` | `false` | `true` evens out the loudness: quiet stretches are raised and the whole ends up near -14 LUFS, the usual loudness of online video. For quiet or uneven voices. `volume` is applied after it. |

The sound is moved before anything is cut. Cuts and zooms stay with the
picture; captions move with the sound. `videoartifex plan` keeps `audio`,
`output` and `focus` of an existing edit and cuts the pauses where they are heard.

`normalize` measures the sound that is left after the cuts. It leaves pauses
quiet as long as their noise is well below the voice (about 16 dB), and doesn't
raise a recording that holds nothing but room noise (under -50 LUFS). In a
sequence, each video is measured on its own, all its clips together; set it on
every item to match them.

### `output`

| Field | Default | Meaning |
|---|---|---|
| `path` | `<input>.edited.mp4` | Relative to the edit file. |
| `width`, `height` | source size | Output frame, e.g. `1080`×`1920` for vertical. |
| `fit` | `"fit"` | For an output of another shape than the video. `"fit"` shows the whole picture with black bars; `"fill"` covers the frame and crops what sticks out. |
| `fps` | source, rounded | One of 24, 25, 30, 50, 60. |
| `crf` | `20` | x264 quality. Lower is better and bigger; 18–24 is sensible. |

With `"fit": "fill"`, `focus` on the edit itself (not inside `output`) is the
point of the picture to keep in view, as fractions like a zoom's `x` and `y`.
Without it the middle stays. At the edges it is clamped, so no black shows:

```json
{ "output": { "width": 1080, "height": 1920, "fit": "fill" }, "focus": { "x": 0.7, "y": 0.5 } }
```

Zoom points stay fractions of the whole picture, also when it is cropped: the
view travels from the focus to the zoom point and back, so a zoom can show
something that is otherwise out of view. Captions are laid out for the output
frame and are never cropped.

`videoartifex render --preview` ignores `path`, renders at 540p and writes
`<input>.preview.mp4`.

## Transcript format (`*.transcript.json`)

```json
{
  "language": "en",
  "words": [
    { "start": 0.42, "end": 0.71, "text": "Hello" },
    { "start": 0.75, "end": 1.10, "text": "everyone." }
  ]
}
```

Times are source seconds. `videoartifex analyze` writes this with whisper. You can
also edit it to fix misheard words before rendering.

## Analysis file (`*.analysis.json`)

Written by `videoartifex analyze`, read by `videoartifex plan`. Useful when editing
by hand:

- `media`: duration, size, fps, whether there is audio.
- `silences`: silent ranges (`noise` dB threshold, default -35).
- `activity`: bursts of on-screen change in part of the frame, with a
  bounding box `{x0, y0, x1, y1}` (fractions) and an `energy` score. Typing,
  menus opening and dialogs appearing show up here; scrolling and full-screen
  changes don't.
- `transcript`: path to the transcript, if any.

## Sequence file (`*.sequence.json`)

A sequence stitches several clips into one video. `videoartifex assemble` (or
its alias `merge`) writes one; `videoartifex render` renders it like an edit
file.

```json
{
  "version": 1,
  "kind": "sequence",
  "script": "script.md",
  "captions": { "position": "bottom" },
  "output": { "width": 1920, "height": 1080 },
  "items": [
    { "input": "intro.mp4", "title": "Intro", "keep": [{ "start": 1.1, "end": 5.5 }] },
    { "input": "takes.mp4", "title": "Install", "keep": [{ "start": 9.6, "end": 12.9 }],
      "zooms": [{ "start": 10, "end": 12, "x": 0.3, "y": 0.4, "scale": 1.8 }],
      "script": "To install it, open a terminal and run npm install.", "match": 0.96 }
  ],
  "unmatched": ["Wrap up: Don't forget to subscribe."]
}
```

| Field | Meaning |
|---|---|
| `kind` | Always `"sequence"`. |
| `items` | Clips in playing order. The same video can appear more than once with different `keep` ranges. |
| `items[].input` | Source video, relative to the sequence file. |
| `items[].keep`, `items[].zooms`, `items[].audio`, `items[].focus` | Same as in an edit file, in that clip's source seconds. Omit `keep` to use the whole clip. |
| `items[].title`, `items[].script`, `items[].match` | Labels from the planner: script section, the lines this item covers, and how closely the take matched (0..1). Informational. |
| `captions` | Caption style (edit-file `captions` without `transcript`) for every item, or `false`. Each item uses `<input>.transcript.json` if it exists. |
| `output` | As in an edit file, for the whole video. Defaults to the first clip's size. With `"fit": "fill"` every clip fills the frame, each around its own `focus`. |
| `script` | The script the plan came from. Informational. |
| `unmatched` | Script lines no clip covered. Informational; the renderer ignores it. |

Output goes to `<name>.edited.mp4` (`<name>.preview.mp4` with `--preview`)
next to the sequence file.

To split a clip, write it as two items: the first keeps everything up to the
split, the second everything from there. Put a zoom that runs across the split
in both, with its full `start` and `end`: it stays one zoom while the two follow
each other. To insert a video, put its item between them.

Clips may differ in size, frame rate and sound. Each is fit inside the output
frame, and a clip without sound is silent.

### How the planner reads a script

Markdown or plain text. `#` headings become section titles; each sentence is
one line to find. Text in `[square brackets]` is a direction, not speech, and
is ignored. Each line is matched against every clip's transcript, word by
word, tolerating filler and misheard words; when a line was recorded more
than once, the later take wins. Consecutive lines from the same take become
one item, and long pauses inside them are cut.
