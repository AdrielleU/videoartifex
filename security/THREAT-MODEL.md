# Threat model (rule 1.6) — keep it to one page; review when the architecture changes

Reviewed: 2026-12-05

A CLI (and Claude Code plugin) that edits videos with native ffmpeg, plus an optional local web editor
(`videoartifex ui`, `src/ui/server.ts`). No cloud upload; transcription runs locally (faster-whisper).

## What we protect
- The user's videos, transcripts and edit plans in the working folder
- The user's machine: ffmpeg and Python run on files the user points at

## Entry points
- CLI arguments and edit JSON (`src/spec.ts` validates it); input video files
- The web editor (no login of its own): file list, upload (videos and `.md`/`.txt` only), range download, render,
  rename and delete, originals included
- The published image (`compose.yaml`, `.github/workflows/release.yml`) and npm package

## Trust boundaries
- Browser → web editor (default `127.0.0.1`) → files inside the chosen folder only
- videoartifex → ffmpeg / Python child processes (`src/ffmpeg.ts`, `src/python.ts`)

## Top threats and what stops them
| Threat | Mitigation | Rule |
|---|---|---|
| Reading or writing outside the folder | `file()` resolves names inside the folder and refuses hidden parts | 7.7 |
| Another website in the same browser starts, renames or deletes something | changes need the page's own origin (`refuseOtherSites`), no CORS header is ever sent, and a local-only server answers to localhost names only | 7.7 |
| Deleting the wrong file | exact names only, the dialog lists every file first, links are deleted and never their target, refused while a job uses the video (`src/ui/files.ts`) | 7.7 |
| Video names in logs | errors are logged with the names of videos and folders blanked (`src/ui/errors.ts`), tags inside videos are left out | 4.5 |
| Unexpected upload types | extension allow list; hidden names refused | 4.7 |
| Malformed edit spec | `validateSpec` / `validateSequence` before rendering | 3.4 |
| Videos committed | `.gitignore`: `data/`, `*.edited.mp4`, `*.preview.mp4` | 4.4 |
| Vulnerable dependency | lockfile committed (`pnpm-lock.yaml`) | 5.1 |

## Open risks
Tracked privately in the company risk register while unfixed; security acknowledged them on 2026-12-05: R-VDA-01, R-VDA-02, R-VDA-03, R-VDA-04.
Details are not published until fixed (then they move to the changelog).
