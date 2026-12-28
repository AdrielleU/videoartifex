import { randomUUID } from "node:crypto";
import { createReadStream, createWriteStream, existsSync, readdirSync, readFileSync, renameSync, rmSync, statSync, watch, writeFileSync, type ReadStream } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { basename, dirname, extname, join, relative, resolve, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { analyze, sidecar } from "../analyze/index.ts";
import { saveText } from "../cleanup.ts";
import { assemble } from "../assemble.ts";
import { isVideoFile, isVideoName, VIDEO } from "../formats.ts";
import { FROM_START, probe, runRaw } from "../ffmpeg.ts";
import { combine, renderSequence, sequenceStem } from "../sequence.ts";
import { plan, type Analysis, type PlanOptions } from "../plan.ts";
import { keptSettings, plainEdit, render } from "../render.ts";
import { validateSequence, validateSpec, type SequenceSpec } from "../spec.ts";
import { loadTranscript } from "../analyze/transcribe.ts";
import { describeError, namesInside } from "./errors.ts";
import { clipsOf, deleteFiles, listFiles, renameFiles, workNames } from "./files.ts";

export const DEFAULT_PORT = 17211;

export interface UiOptions {
    dir: string;
    port?: number;
    host?: string;
    /** What the program itself prints. Never pass it a file name: those are for the page only. */
    log?: (msg: string) => void;
}

const TYPES: Record<string, string> = {
    ".mp4": "video/mp4", ".m4v": "video/mp4", ".mov": "video/quicktime", ".webm": "video/webm",
    ".mkv": "video/x-matroska", ".png": "image/png", ".json": "application/json",
    ".md": "text/markdown; charset=utf-8", ".txt": "text/plain; charset=utf-8",
};
/** Pure modules the page imports, so its live preview uses the renderer's own math. */
const LIBS = new Set(["timeline", "zoom", "captions", "splice"]);
const SRC_DIR = dirname(dirname(fileURLToPath(import.meta.url)));
const LIB_EXT = extname(fileURLToPath(import.meta.url));

const PAGE_FILE = join(dirname(fileURLToPath(import.meta.url)), "page.html");

export const isOutput = (name: string) => /\.(edited|preview)\.mp4$/.test(name);
export const isSequenceFile = (name: string) => name.endsWith(".sequence.json");
const SCRIPT = new Set([".md", ".txt"]);
const stem = (name: string) => basename(name, extname(name));
const ACTIONS = new Set(["analyze", "plan", "auto", "preview", "render", "convert", "assemble"]);

interface Job {
    video: string;
    action: string;
    progress: number;
    log: string[];
    error?: string;
    /** The new video a conversion made. */
    made?: string;
    done: boolean;
}

/**
 * Local web UI for one folder of videos. The edit files on disk stay the
 * source of truth: the page saves every change to `<name>.edit.json`, and
 * edits made elsewhere (by Claude Code, an editor, the CLI) show up in the
 * page as soon as the file changes.
 */
export function startUi(opts: UiOptions): Promise<{ url: string; close: () => void; describe: (e: unknown) => string }> {
    const dir = resolve(opts.dir);
    const log = opts.log ?? (() => { });
    const clients = new Set<ServerResponse>();
    let job: Job | null = null;
    /** An error for the log: the reason, without the names of videos. */
    const describe = (e: unknown, ...names: (string | null | undefined)[]) => {
        let here: string[] = [];
        try { here = readdirSync(dir); } catch { /* the folder is gone, which may be the error */ }
        return describeError(e, dir, [...here, ...names, job?.video, ...jobClips].filter(n => typeof n === "string"));
    };
    /** Errors reported by pages this minute: one stuck in a loop must not fill the log. */
    const reports = { minute: 0, count: 0 };
    function reportFromPage(text: string) {
        const minute = Math.floor(Date.now() / 60000);
        if (reports.minute !== minute) Object.assign(reports, { minute, count: 0 });
        if (++reports.count > 20) return;
        let message: unknown;
        try { message = (JSON.parse(text) as { message?: unknown }).message; } catch { /* not from our page */ }
        if (typeof message === "string" && message.trim()) log(`page error: ${describe(message.slice(0, 4000))}`);
    }
    /** The clips the job works on, next to `job.video` itself. */
    let jobClips: string[] = [];
    const busy = () => new Set(job && !job.done ? [job.video, ...workNames(job.video), ...jobClips] : []);

    const send = (data: unknown) => {
        const msg = `data: ${JSON.stringify(data)}\n\n`;
        for (const c of clients) c.write(msg);
    };

    // Coalesce bursts of fs events (editors write files in several steps).
    let pending = new Set<string>();
    let timer: NodeJS.Timeout | null = null;
    const watcher = watch(dir, (_event, name) => {
        if (!name || name.startsWith(".")) return;
        // Outputs being written fire constantly during a render; the job's end announces them.
        if (job && !job.done && isOutput(name)) return;
        pending.add(name);
        timer ??= setTimeout(() => {
            send({ type: "files", names: [...pending] });
            pending = new Set();
            timer = null;
        }, 150);
    });

    /** Resolves a bare file name inside the folder; rejects anything else. */
    const file = (name: string | null): string => {
        if (!name) throw new HttpError(400, "bad file name");
        const p = resolve(dir, name);
        // Sequences may point into subfolders, but never outside this folder or at hidden files.
        if (!p.startsWith(dir + sep) || relative(dir, p).split(sep).some(part => part.startsWith("."))) throw new HttpError(400, "bad file name");
        if (!existsSync(p)) throw new HttpError(404, `${name} not found`);
        return p;
    };

    const readJson = (p: string): unknown => (existsSync(p) ? JSON.parse(readFileSync(p, "utf8")) : undefined);

    function listVideos() {
        return readdirSync(dir)
            .filter(n => !n.startsWith(".") && !isOutput(n) && isVideoFile(join(dir, n)))
            .sort()
            .map(name => {
                const s = stem(name);
                const has = (suffix: string) => existsSync(join(dir, `${s}.${suffix}`));
                return {
                    name,
                    analyzed: has("analysis.json"),
                    edit: has("edit.json"),
                    edited: has("edited.mp4"),
                    preview: has("preview.mp4"),
                };
            });
    }

    function listSequences() {
        return readdirSync(dir).filter(n => isSequenceFile(n) && !n.startsWith(".")).sort().map(name => ({
            name,
            edited: existsSync(join(dir, `${sequenceStem(name)}.edited.mp4`)),
        }));
    }

    const listScripts = () => readdirSync(dir).filter(n => SCRIPT.has(extname(n).toLowerCase()) && !n.startsWith(".")).sort();

    const outputs = (outStem: string) => {
        const mtime = (kind: string) => {
            const p = join(dir, `${outStem}.${kind}.mp4`);
            return existsSync(p) ? statSync(p).mtimeMs : null;
        };
        return { edited: mtime("edited"), preview: mtime("preview") };
    };

    /** What the page needs to preview one clip: probe, analysis and transcript. */
    function clipInfo(video: string) {
        const analysis = readJson(sidecar(video, "analysis.json")) as Analysis | undefined;
        const transcript = analysis?.transcript ? join(dirname(video), analysis.transcript) : sidecar(video, "transcript.json");
        let words: unknown[] = [];
        if (existsSync(transcript)) {
            try {
                words = loadTranscript(transcript).words;
            } catch { /* shown as no captions */ }
        }
        return {
            media: analysis?.media ?? probe(video),
            silences: analysis?.silences ?? [],
            activity: analysis?.activity ?? [],
            analyzed: !!analysis,
            words,
        };
    }

    function sequence(name: string) {
        const p = file(name);
        const text = readFileSync(p, "utf8");
        let seq: SequenceSpec | null = null;
        let error: string | null = null;
        try {
            seq = validateSequence(JSON.parse(text));
        } catch (e) {
            error = (e as Error).message;
        }
        // Sequence paths are relative to the sequence file, which sits in the folder.
        const items = (seq?.items ?? []).map(item => {
            try {
                return { ...clipInfo(file(item.input)), error: null };
            } catch (e) {
                return { error: (e as Error).message };
            }
        });
        let script: string | null = null;
        if (seq?.script) {
            try {
                script = readFileSync(file(seq.script), "utf8");
            } catch { /* missing script is fine */ }
        }
        const outStem = sequenceStem(name);
        return { name, seq, text, error, items, script, outStem, outputs: outputs(outStem), scripts: listScripts() };
    }

    function saveSequence(name: string, body: string) {
        if (!isSequenceFile(name) || name !== basename(name)) throw new HttpError(400, "sequence files are named <name>.sequence.json");
        let data: unknown;
        try {
            data = JSON.parse(body);
            validateSequence(data);
        } catch (e) {
            throw new HttpError(400, (e as Error).message);
        }
        saveText(join(dir, name), JSON.stringify(data, null, 2) + "\n");
    }

    /**
     * Joins videos into a new sequence file, without analyzing them. Nothing is
     * ever replaced: a name that is in use, also by a video or a render the
     * new one would write over, gets a number.
     */
    function combineVideos(body: { videos?: unknown; name?: unknown }) {
        const videos = body.videos;
        if (!Array.isArray(videos) || !videos.length || !videos.every(v => typeof v === "string")) throw new HttpError(400, "pick at least one video");
        for (const v of videos) {
            file(v);
            if (!isVideoName(v)) throw new HttpError(400, `${v} is not a video`);
        }
        const wanted = (typeof body.name === "string" ? body.name : "").replace(/\.sequence\.json$/, "").replace(/[\x00-\x1f/\\]/g, "").trim();
        if (wanted.startsWith(".")) throw new HttpError(400, "a name can't start with a dot");
        const base = wanted || (videos.length === 1 ? `${stem(videos[0]!)}-combined` : "combined");
        const used = new Set(readdirSync(dir).map(n => n.replace(/\.(sequence\.json|(edited|preview)\.mp4)$/, "")).concat(listVideos().map(v => stem(v.name))));
        let free = base;
        for (let i = 2; used.has(free); i++) free = `${base}-${i}`;
        const { sequence: seq, ignored } = combine(dir, videos);
        const name = `${free}.sequence.json`;
        writeFileSync(join(dir, name), JSON.stringify(seq, null, 2) + "\n", { flag: "wx" });
        log(`combined ${videos.length} videos`);
        return { name, ignored };
    }

    const thumbs = new Map<string, Buffer>();
    async function thumb(req: IncomingMessage, res: ServerResponse, name: string, t: number) {
        const p = file(name);
        const key = `${p}@${t.toFixed(2)}@${statSync(p).mtimeMs}`;
        // A name can mean another video after a delete or rename, so the browser asks each time.
        const headers = { "Cache-Control": "no-cache", ETag: `"${Buffer.from(key).toString("base64url")}"` };
        if (req.headers["if-none-match"] === headers.ETag) {
            res.writeHead(304, headers);
            res.end();
            return;
        }
        let img = thumbs.get(key);
        if (!img) {
            const chunks: Buffer[] = [];
            await runRaw(["-ss", String(Math.max(0, t)), "-i", p, "-frames:v", "1", "-vf", "scale=320:-2", "-f", "image2pipe", "-c:v", "mjpeg", "-q:v", "5", "pipe:1"], c => chunks.push(c));
            img = Buffer.concat(chunks);
            if (thumbs.size > 500) thumbs.clear();
            thumbs.set(key, img);
        }
        res.writeHead(200, { "Content-Type": "image/jpeg", ...headers });
        res.end(img);
    }

    /** Loudness of the sound, PEAK_RATE values a second (0..255), for the waveform on the timeline. */
    const waves = new Map<string, Promise<string>>();
    function peaks(name: string): Promise<string> {
        const p = file(name);
        const key = `${p}@${statSync(p).mtimeMs}`;
        let wave = waves.get(key);
        if (!wave) {
            wave = measurePeaks(p);
            wave.catch(() => waves.delete(key));
            if (waves.size > 50) waves.clear();
            waves.set(key, wave);
        }
        return wave;
    }

    /**
     * `<name>.edit.json` is only this video's edit if its input points back at
     * it: `clip-beat.edit.json` may well be the edit that rendered
     * `clip-beat.mp4` from `clip.mp4`. Returns why not, or null.
     */
    function foreignEdit(video: string, spec: { input?: unknown }): string | null {
        const input = typeof spec.input === "string" ? resolve(dir, spec.input) : null;
        return input && input !== video ? `${basename(sidecar(video, "edit.json"))} is the edit for ${spec.input}, not ${basename(video)}. Rename it to use it here.` : null;
    }

    function project(name: string) {
        const video = file(name);
        const s = stem(name);
        const analysis = readJson(sidecar(video, "analysis.json")) as Analysis | undefined;
        const media = analysis?.media ?? probe(video);

        const editPath = sidecar(video, "edit.json");
        let edit: unknown;
        let editText: string | undefined;
        let editError: string | undefined;
        if (existsSync(editPath)) {
            editText = readFileSync(editPath, "utf8");
            try {
                edit = validateSpec(JSON.parse(editText));
                editError = foreignEdit(video, edit as { input?: unknown }) ?? undefined;
                if (editError) edit = undefined;
            } catch (e) {
                editError = (e as Error).message;
            }
        }

        const spec = edit as { captions?: { transcript?: string } | false } | undefined;
        const transcriptRef = (spec?.captions && spec.captions.transcript) || analysis?.transcript;
        let words: unknown[] = [];
        if (transcriptRef && existsSync(join(dir, transcriptRef))) {
            try {
                words = loadTranscript(join(dir, transcriptRef)).words;
            } catch { /* shown as no captions */ }
        }
        return {
            name,
            media,
            silences: analysis?.silences ?? [],
            activity: analysis?.activity ?? [],
            analyzed: !!analysis,
            edit: edit ?? null,
            editText: editText ?? null,
            editError: editError ?? null,
            words,
            outStem: s,
            outputs: outputs(s),
        };
    }

    function saveEdit(name: string, body: string) {
        const video = file(name);
        let data: unknown;
        try {
            data = JSON.parse(body);
        } catch (e) {
            throw new HttpError(400, `not JSON: ${(e as Error).message}`);
        }
        try {
            validateSpec(data);
        } catch (e) {
            throw new HttpError(400, (e as Error).message);
        }
        saveText(sidecar(video, "edit.json"), JSON.stringify(data, null, 2) + "\n");
    }

    interface JobBody extends PlanOptions {
        videos?: string[];
        script?: string | null;
        name?: string;
    }

    function startJob(name: string, action: string, planOpts: JobBody) {
        if (job && !job.done) throw new HttpError(409, `busy: ${job.action} ${job.video}`);
        if (!ACTIONS.has(action)) throw new HttpError(400, "unknown action");
        if (action === "assemble") {
            if (!isSequenceFile(name) || name !== basename(name)) throw new HttpError(400, "name must end in .sequence.json");
            if (!planOpts.videos?.length) throw new HttpError(400, "pick at least one video");
            planOpts.videos.forEach(file);
            if (planOpts.script) file(planOpts.script);
        } else if (isSequenceFile(name)) {
            file(name);
            if (action !== "preview" && action !== "render") throw new HttpError(400, `can't ${action} a sequence`);
        }
        const video = action === "assemble" ? join(dir, name) : file(name);
        if (action !== "assemble" && !isSequenceFile(name)) {
            let own: { input?: unknown } | undefined;
            try {
                own = readJson(sidecar(video, "edit.json")) as typeof own;
            } catch { /* a broken edit fails in the job itself, with its own message */ }
            const foreign = own && foreignEdit(video, own);
            if (foreign) throw new HttpError(409, foreign);
        }
        const j: Job = { video: name, action, progress: 0, log: [], done: false };
        job = j;
        jobClips = action === "assemble" ? planOpts.videos!.map(n => basename(n)) : isSequenceFile(name) ? clipsOf(dir, name) : [];
        const began = Date.now();
        const say = (msg: string) => {
            j.log.push(msg);
            send({ type: "job", job: j });
        };
        const onProgress = (f: number) => {
            if (Math.floor(f * 100) === Math.floor(j.progress * 100)) return;
            j.progress = f;
            send({ type: "job", job: j });
        };

        const writePlan = (analysis: Analysis) => {
            const spec = plan(analysis, { ...planOpts, kept: keptSettings(sidecar(video, "edit.json")) });
            saveText(sidecar(video, "edit.json"), JSON.stringify(spec, null, 2) + "\n");
            say(`planned: ${spec.keep?.length ?? 1} kept ranges, ${spec.zooms?.length ?? 0} zooms, captions ${spec.captions ? "on" : "off"}`);
        };
        const doRender = async (preview: boolean) => {
            // Without an edit the whole video comes out as it is, as an MP4: nobody asked for cuts or captions.
            const edit = sidecar(video, "edit.json");
            const r = await render(existsSync(edit) ? edit : plainEdit(video), { preview, onProgress });
            say(`rendered ${basename(r.output)}: ${r.sourceDuration.toFixed(1)} s -> ${r.duration.toFixed(1)} s in ${r.seconds.toFixed(1)} s`);
        };

        (async () => {
            say(`${action} started`);
            log(`${action} started`);
            if (action === "assemble") {
                const { sequence: seq } = await assemble({
                    ...planOpts,
                    videos: planOpts.videos!.map(v => join(dir, v)),
                    script: planOpts.script ? join(dir, planOpts.script) : undefined,
                    out: video,
                    log: say,
                    quiet: true,
                });
                saveText(video, JSON.stringify(seq, null, 2) + "\n");
                say(`planned ${seq.items.length} clips${seq.unmatched?.length ? `, ${seq.unmatched.length} script lines not found` : ""}`);
                return;
            }
            if (isSequenceFile(name)) {
                const r = await renderSequence(video, { preview: action === "preview", onProgress });
                say(`rendered ${basename(r.output)}: ${r.items} clips, ${r.duration.toFixed(1)} s in ${r.seconds.toFixed(1)} s`);
                return;
            }
            switch (action) {
                case "analyze":
                    await analyze(video, { quiet: true, log: say, noTranscript: planOpts.captions === false });
                    break;
                case "plan": {
                    const a = readJson(sidecar(video, "analysis.json")) as Analysis | undefined;
                    writePlan(a ?? (await analyze(video, { quiet: true, log: say })).analysis);
                    break;
                }
                case "auto":
                    writePlan((await analyze(video, { quiet: true, log: say, noTranscript: planOpts.captions === false })).analysis);
                    await doRender(false);
                    break;
                case "preview":
                case "render":
                    await doRender(action === "preview");
                    break;
                case "convert": {
                    const made = freeName(`${stem(video)}-converted.mp4`);
                    const r = await render(plainEdit(video), { output: join(dir, made), onProgress });
                    j.made = made;
                    say(`converted to ${made} in ${r.seconds.toFixed(1)} s`);
                    break;
                }
                default:
                    throw new Error(`unknown action ${action}`);
            }
        })()
            .then(() => log(`${action} done in ${((Date.now() - began) / 1000).toFixed(1)} s`))
            .catch((e: Error) => {
                // The page gets the message as it is, the log gets it without names.
                const file = isSequenceFile(name) ? video : sidecar(video, "edit.json");
                log(`${action} failed: ${describe(e, planOpts.script, ...namesInside(file))}`);
                j.error = e.message;
                say(`error: ${e.message}`);
            })
            .finally(() => {
                j.done = true;
                j.progress = 1;
                send({ type: "job", job: j });
                send({ type: "files", names: [name] });
            });
    }

    /** The name, with a number if it is taken. Two videos also can't differ in the ending only: they would share one edit and one export. */
    function freeName(name: string) {
        const stems = new Set(isVideoName(name) ? readdirSync(dir).filter(n => isVideoName(n) && !isOutput(n)).map(stem) : []);
        const taken = (n: string) => existsSync(join(dir, n)) || stems.has(stem(n));
        let free = name;
        for (let i = 2; taken(free); i++) free = `${stem(name)}-${i}${extname(name)}`;
        return free;
    }

    /**
     * Streams an uploaded video or script into the folder. It lands as a hidden
     * file first, so the watcher and the list only see it once it's complete.
     * An existing file is never replaced: the upload gets a free name instead.
     */
    async function upload(req: IncomingMessage, raw: string | null) {
        const name = basename(raw ?? "").replace(/[\x00-\x1f/\\]/g, "").trim();
        const ext = extname(name).toLowerCase();
        if (!name || name.startsWith(".") || !(isVideoName(name) || SCRIPT.has(ext))) throw new HttpError(400, `can't upload ${raw}: videos (${[...VIDEO].join(" ")}) and scripts (.md .txt) only`);
        if (isOutput(name)) throw new HttpError(400, "names ending in .edited.mp4 or .preview.mp4 are reserved for renders");
        let final = freeName(name);
        const tmp = join(dir, `.upload-${process.pid}-${Date.now()}-${final}`);
        try {
            await pipeline(req, createWriteStream(tmp));
            // The name may have been taken while the file came in, by a rename for example.
            final = freeName(name);
            renameSync(tmp, join(dir, final));
        } catch (e) {
            rmSync(tmp, { force: true });
            log(`upload failed: ${describe(e, name, final)}`);
            throw e;
        }
        log("upload done");
        return final;
    }

    function serveFile(req: IncomingMessage, res: ServerResponse, p: string, download = false) {
        const size = statSync(p).size;
        const type = TYPES[extname(p).toLowerCase()] ?? "application/octet-stream";
        const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? "");
        const headers: Record<string, string> = { "Content-Type": type, "Accept-Ranges": "bytes", "Cache-Control": "no-cache" };
        if (download) headers["Content-Disposition"] = `attachment; filename*=UTF-8''${encodeURIComponent(basename(p))}`;
        if (!range) {
            res.writeHead(200, { ...headers, "Content-Length": size });
            sendFile(createReadStream(p), res);
            return;
        }
        // Video elements seek with byte ranges.
        let start = range[1] ? Number(range[1]) : size - Number(range[2]);
        let end = range[1] && range[2] ? Number(range[2]) : size - 1;
        start = Math.max(0, start);
        end = Math.min(end, size - 1);
        if (start > end) {
            res.writeHead(416, { "Content-Range": `bytes */${size}` });
            res.end();
            return;
        }
        res.writeHead(206, { ...headers, "Content-Range": `bytes ${start}-${end}/${size}`, "Content-Length": end - start + 1 });
        sendFile(createReadStream(p, { start, end }), res);
    }

    /** Every open page hears of it at once, so none goes on saving to the old name. */
    function remove(name: string, what: string | null) {
        const deleted = deleteFiles(dir, name, what, busy());
        if (what === "all" && job?.video === name) job = null;
        const event = { type: "deleted", id: randomUUID(), name, what, deleted };
        send(event);
        log("delete done");
        return event;
    }

    function rename(from: string, to: string) {
        const { names, kept } = renameFiles(dir, from, to, busy());
        if (job?.video === from) job.video = to;
        const event = { type: "renamed", id: randomUUID(), from, to, names, kept };
        send(event);
        log("rename done");
        return event;
    }

    async function lib(res: ServerResponse, name: string) {
        if (!LIBS.has(name)) throw new HttpError(404, "not found");
        let code = readFileSync(join(SRC_DIR, name + LIB_EXT), "utf8");
        if (LIB_EXT === ".ts") {
            // Running from source (npm run dev): strip types so the browser can load it.
            const { stripTypeScriptTypes } = await import("node:module") as unknown as { stripTypeScriptTypes: (s: string) => string };
            code = stripTypeScriptTypes(code);
        }
        res.writeHead(200, { "Content-Type": "text/javascript", "Cache-Control": "no-cache" });
        res.end(code);
    }

    const loopback = isLoopback(opts.host ?? "127.0.0.1");

    /**
     * There is no login, so other websites open in the same browser must not get to act here: no
     * changes asked for by another site's page, and on a local-only server no other host name (a
     * site can point its own name at 127.0.0.1 to look like this page).
     */
    function refuseOtherSites(req: IncomingMessage) {
        const host = req.headers.host ?? "";
        if (loopback && !isLoopback(hostName(host))) throw new HttpError(403, "open this page as http://localhost");
        if (req.method === "GET" || req.method === "HEAD") return;
        const { origin } = req.headers;
        const site = req.headers["sec-fetch-site"];
        if ((origin !== undefined && hostName(origin.replace(/^https?:\/\//, "")) !== hostName(host)) || (site !== undefined && site !== "same-origin" && site !== "none")) {
            throw new HttpError(403, "refused: asked for by another website");
        }
    }

    async function handle(req: IncomingMessage, res: ServerResponse) {
        refuseOtherSites(req);
        const url = new URL(req.url ?? "/", "http://localhost");
        const path = url.pathname;
        const v = url.searchParams.get("v");
        const json = (data: unknown, status = 200) => {
            res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-cache" });
            res.end(JSON.stringify(data));
        };

        if (req.method === "GET" && path === "/") {
            res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
            res.end(readFileSync(PAGE_FILE, "utf8").replaceAll("__LIB_EXT__", LIB_EXT));
        } else if (req.method === "GET" && path.startsWith("/lib/")) {
            await lib(res, basename(path, LIB_EXT));
        } else if (req.method === "GET" && path === "/api/videos") {
            json({ dir, videos: listVideos(), sequences: listSequences(), scripts: listScripts(), job });
        } else if (req.method === "GET" && path === "/api/project") {
            json(project(v ?? ""));
        } else if (req.method === "GET" && path === "/api/sequence") {
            json(sequence(url.searchParams.get("s") ?? ""));
        } else if (req.method === "PUT" && path === "/api/sequence") {
            const text = await body(req);
            // A page that is only saving must not bring back a sequence that was deleted or renamed.
            if (url.searchParams.has("existing")) file(url.searchParams.get("s"));
            saveSequence(url.searchParams.get("s") ?? "", text);
            json({ ok: true });
        } else if (req.method === "POST" && path === "/api/combine") {
            json(combineVideos(JSON.parse((await body(req)) || "{}")));
        } else if (req.method === "GET" && path === "/api/thumb") {
            await thumb(req, res, url.searchParams.get("f") ?? "", Number(url.searchParams.get("t") ?? 0) || 0);
        } else if (req.method === "GET" && path === "/api/peaks") {
            json({ rate: PEAK_RATE, peaks: await peaks(v ?? "") });
        } else if (req.method === "PUT" && path === "/api/edit") {
            saveEdit(v ?? "", await body(req));
            json({ ok: true });
        } else if (req.method === "POST" && path === "/api/run") {
            const o = JSON.parse((await body(req)) || "{}") as JobBody;
            startJob(v ?? "", url.searchParams.get("action") ?? "", o);
            json({ ok: true });
        } else if (req.method === "PUT" && path === "/api/upload") {
            json({ ok: true, name: await upload(req, url.searchParams.get("name")) });
        } else if (req.method === "POST" && path === "/api/error") {
            reportFromPage(await body(req));
            json({ ok: true });
        } else if (req.method === "GET" && path === "/api/files") {
            json(listFiles(dir, url.searchParams.get("name") ?? ""));
        } else if (req.method === "DELETE" && path === "/api/files") {
            // DELETE and PUT only: a browser never sends those here from another website.
            json(remove(url.searchParams.get("name") ?? "", url.searchParams.get("what")));
        } else if (req.method === "PUT" && path === "/api/rename") {
            json(rename(url.searchParams.get("name") ?? "", url.searchParams.get("to") ?? ""));
        } else if (req.method === "GET" && path === "/api/events") {
            res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
            res.write(`data: ${JSON.stringify({ type: "hello", job })}\n\n`);
            clients.add(res);
            req.on("close", () => clients.delete(res));
        } else if (req.method === "GET" && path.startsWith("/file/")) {
            serveFile(req, res, file(decodeURIComponent(path.slice(6))), url.searchParams.has("download"));
        } else {
            throw new HttpError(404, "not found");
        }
    }

    const server = createServer((req, res) => {
        handle(req, res).catch((e: Error) => {
            const status = e instanceof HttpError ? e.status : 500;
            // An upload has already said so itself. A page that goes away halfway is not an error.
            if (status >= 500 && !req.url?.startsWith("/api/upload") && !req.destroyed) {
                const url = new URL(req.url ?? "/", "http://localhost");
                log(`error in ${req.method} ${url.pathname.startsWith("/file/") ? "/file/" : url.pathname}: ${describe(e, ...url.searchParams.values())}`);
            }
            if (!res.headersSent) res.writeHead(status, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: e.message }));
        });
    });
    // Keep SSE connections alive through proxies and idle timeouts.
    const ping = setInterval(() => { for (const c of clients) c.write(": ping\n\n"); }, 25000);

    const port = opts.port ?? DEFAULT_PORT;
    const host = opts.host ?? "127.0.0.1";
    return new Promise((ok, fail) => {
        server.once("error", fail);
        server.listen(port, host, () => {
            const shown = host === "0.0.0.0" || host === "::" ? "localhost" : host;
            const actual = (server.address() as { port: number }).port;
            ok({
                url: `http://${shown}:${actual}`,
                describe,
                close: () => {
                    clearInterval(ping);
                    watcher.close();
                    for (const c of clients) c.end();
                    server.close();
                },
            });
        });
    });
}

/** The name in `name:port`, `[::1]:port` or `name`. */
const hostName = (host: string) => host.replace(/:\d+$/, "").toLowerCase();
const isLoopback = (host: string) => /^(localhost|127(\.\d+){3}|\[?::1\]?)$/i.test(host);

const PEAK_RATE = 50;

/** The loudest sample of every 1/PEAK_RATE second, one byte each, as base64. */
async function measurePeaks(file: string): Promise<string> {
    const rate = 8000;
    const per = rate / PEAK_RATE;
    const out: number[] = [];
    let rest: Buffer = Buffer.alloc(0);
    let max = 0;
    let n = 0;
    await runRaw(["-i", file, "-map", "0:a:0", ...FROM_START, "-ac", "1", "-ar", String(rate), "-f", "s16le", "pipe:1"], chunk => {
        const b = rest.length ? Buffer.concat([rest, chunk]) : chunk;
        const end = b.length - (b.length % 2);
        for (let i = 0; i < end; i += 2) {
            max = Math.max(max, Math.abs(b.readInt16LE(i)));
            if (++n === per) { out.push(Math.min(255, max >> 7)); max = 0; n = 0; }
        }
        rest = b.subarray(end);
    });
    return Buffer.from(out).toString("base64");
}

/** A file that is deleted just before it is sent ends that request, not the program (with its path in the log). */
function sendFile(from: ReadStream, res: ServerResponse) {
    from.on("error", () => res.destroy());
    from.pipe(res);
}

export class HttpError extends Error {
    status: number;
    constructor(status: number, message: string) {
        super(message);
        this.status = status;
    }
}

function body(req: IncomingMessage): Promise<string> {
    return new Promise((ok, fail) => {
        const chunks: Buffer[] = [];
        let size = 0;
        req.on("data", (c: Buffer) => {
            size += c.length;
            if (size > 5 * 1024 * 1024) {
                fail(new HttpError(413, "request too large"));
                req.destroy();
            }
            chunks.push(c);
        });
        req.on("end", () => ok(Buffer.concat(chunks).toString("utf8")));
        req.on("error", fail);
    });
}
