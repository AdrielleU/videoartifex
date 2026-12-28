# Data classification and flow (rules 4.1–4.7)

Reviewed: 2026-12-05

All data stays on the user's machine; the project stores nothing.

| Data | Class | Comes from | Stored in | Who can access (15.3) | Retention (21.4) |
|---|---|---|---|---|---|
| Source videos and uploads | confidential (may show people, screens) | the user | the working folder (`./data` in Docker, git-ignored) | the user | until the user deletes them |
| Analysis, transcript, edit JSON | confidential | videoartifex | next to the video (`*.analysis.json`, `*.transcript.json`, `*.edit.json`) | the user | until deleted |
| Rendered videos | confidential | ffmpeg | next to the video (`*.edited.mp4`) | the user | until deleted |
| Temp files | confidential | renders | the system temp folder (`videoartifex-*`) and `.partial-*` beside the output | the user | removed after use, also when a run fails or is closed; a hard kill (SIGKILL) can leave them |

## Encryption per data store (rules 14.1–14.12)
| Store | At rest | In transit | In backup | Keys held by |
|---|---|---|---|---|
| Working folder | the user's disk | — | the user's | the user |
| Browser ↔ web editor | — | plain HTTP (local by default) | — | — |
| Model and package downloads | — | TLS | — | — |

## Third-party services that receive data (rules 20.2, 20.3)
| Service | Data it receives | Agreement (SOC 2 report / BAA / DPA) |
|---|---|---|
| None | faster-whisper models and Python packages are downloaded (via uv); no video or text is sent | — |
| Claude Code (if the user uses the plugin) | analysis and edit JSON the user's agent reads | the user's own provider terms |

Classes: public · internal · confidential · PHI/PII.

## Rules for this project
- Real recordings never enter the image (`.dockerignore`: `*.mp4`, `*.mov`, `*.mkv`, `*.webm`). `.gitignore` covers only `data/` and rendered outputs, so keep source videos in `data/`.
