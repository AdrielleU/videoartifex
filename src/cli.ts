#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { analyze, sidecar } from "./analyze/index.ts";
import { detectBeats, snapToBeat, validateBeats, type Beats } from "./analyze/beats.ts";
import { saveText, tempDir } from "./cleanup.ts";
import { checkFfmpeg, ffmpegMajor } from "./ffmpeg.ts";
import { isVideoFile, isVideoName } from "./formats.ts";
import { snapshot } from "./frames.ts";
import { plan, type Analysis, type PlanOptions } from "./plan.ts";
import { keptSettings, loadSpec, plainEdit, render, type RenderResult } from "./render.ts";
import { DEFAULT_PORT, startUi } from "./ui/server.ts";
import { assemble } from "./assemble.ts";
import { loadSequence, renderSequence } from "./sequence.ts";
import { isSequence, validateSpec, type SequenceSpec } from "./spec.ts";
import { pythonFor } from "./python.ts";

const HELP = `VideoArtifex: edit videos with native ffmpeg, made for Claude Code

Usage:
  videoartifex auto <video> [--preview]       analyze + plan + render in one go
  videoartifex analyze <video>                silences, on-screen activity, transcript
  videoartifex plan <video>                   write <name>.edit.json from the analysis
  videoartifex render <edit.json> [--preview] render the edit to MP4
  videoartifex convert <video>                any video (MOV, MKV, AVI, WMV...) to <name>-converted.mp4,
                                            whole and unchanged (-o for another name)
  videoartifex assemble <videos|folder...> [--script script.md]
                                            plan one video stitched from many clips
                                            (writes <name>.sequence.json; render it)
  videoartifex merge ...                      same as assemble
  videoartifex beats <video> [--from 9.5 --to 12.8]
                                            tempo and beat times (<name>.beats.json); with a
                                            range, snaps it to beats and lists the beats near it
  videoartifex trim <video> --from <s> --to <s> [--beats] [-o clip.mp4]
                                            keep only that range in the video's edit (--beats
                                            snaps both ends to the nearest beat); -o clip.mp4
                                            renders the range as a new clip instead
  videoartifex frames <video> --at 3,7.5      PNG snapshots (--grid to read focus points, --width px)
  videoartifex validate <edit.json>           check an edit file
  videoartifex ui [folder]                    web editor at http://localhost:17211 (--port, --host)
  videoartifex doctor                         check ffmpeg, transcription and beat detection

Analyze options:
  --transcript <file>   use an existing transcript (JSON, SRT, VTT)
  --no-transcript       skip captions
  --model <name>        whisper model: tiny, base (default), small, medium, large-v3
  --language <code>     e.g. en; detected if omitted
  --noise <dB>          silence threshold, default -35

Plan options:
  --no-cut --no-zoom --no-captions   turn a step off
  --min-silence <s>     shortest pause to cut, default 0.6
  --pad <s>             silence kept around each cut, default 0.15
  --max-zoom <x>        largest auto-zoom, default 2.2

Assemble / merge options:
  --script <file>       order and trim clips to follow a script (Markdown or text)
  --name <name>         sequence name, default "sequence" (or the script's name)
  --min-match <0..1>    how closely a take must match a script line, default 0.5

Render options:
  --preview             fast 540p draft (<name>.preview.mp4)
  -o, --output <file>   output path

Edit file format: https://github.com/AdrielleU/videoartifex/blob/main/skills/videoartifex/edit-format.md
`;

const opts = {
    help: { type: "boolean", short: "h" },
    preview: { type: "boolean" },
    output: { type: "string", short: "o" },
    transcript: { type: "string" },
    "no-transcript": { type: "boolean" },
    force: { type: "boolean" },
    model: { type: "string" },
    language: { type: "string" },
    noise: { type: "string" },
    "no-cut": { type: "boolean" },
    "no-zoom": { type: "boolean" },
    "no-captions": { type: "boolean" },
    "min-silence": { type: "string" },
    pad: { type: "string" },
    "max-zoom": { type: "string" },
    at: { type: "string" },
    grid: { type: "boolean" },
    width: { type: "string" },
    json: { type: "boolean" },
    port: { type: "string" },
    script: { type: "string" },
    name: { type: "string" },
    "min-match": { type: "string" },
    host: { type: "string" },
    from: { type: "string" },
    to: { type: "string" },
    beats: { type: "boolean" },
} as const;

type Values = ReturnType<typeof parseArgs<{ options: typeof opts; allowPositionals: true }>>["values"];

const log = (msg: string) => process.stderr.write(msg + "\n");

function num(v: string | undefined, name: string): number | undefined {
    if (v === undefined) return undefined;
    const n = Number(v);
    if (!Number.isFinite(n)) throw new Error(`--${name} must be a number`);
    return n;
}

function need(arg: string | undefined, what: string): string {
    if (!arg) throw new Error(`missing ${what}. Run videoartifex --help.`);
    if (!existsSync(arg)) throw new Error(`${arg} not found`);
    return arg;
}

function planOptions(v: Values): PlanOptions {
    return {
        cutSilences: !v["no-cut"],
        zooms: !v["no-zoom"],
        captions: !v["no-captions"],
        minSilence: num(v["min-silence"], "min-silence"),
        pad: num(v.pad, "pad"),
        maxScale: num(v["max-zoom"], "max-zoom"),
    };
}

async function doAnalyze(video: string, v: Values) {
    return analyze(video, {
        noTranscript: v["no-transcript"] || v["no-captions"],
        transcript: v.transcript,
        force: v.force,
        model: v.model,
        language: v.language,
        noiseDb: num(v.noise, "noise"),
        log,
    });
}

function doPlan(analysisFile: string, analysis: Analysis, v: Values, out?: string): string {
    const file = out ?? sidecar(resolve(dirname(analysisFile), analysis.input), "edit.json");
    const spec = plan(analysis, { ...planOptions(v), kept: keptSettings(file) });
    saveText(file, JSON.stringify(spec, null, 2) + "\n");
    const kept = spec.keep?.reduce((n, r) => n + r.end - r.start, 0) ?? analysis.media.duration;
    log(`plan: keep ${kept.toFixed(1)} of ${analysis.media.duration.toFixed(1)} s, ${spec.zooms?.length ?? 0} zooms, captions ${spec.captions ? "on" : "off"}`);
    log(`wrote ${file}`);
    return file;
}

/** Reuses `<name>.beats.json` unless --force. */
async function getBeats(video: string, force?: boolean): Promise<Beats> {
    const file = sidecar(video, "beats.json");
    if (!force && existsSync(file)) return validateBeats(JSON.parse(readFileSync(file, "utf8")));
    log("detecting beats...");
    const b = await detectBeats(video, file);
    log(`wrote ${file}`);
    return b;
}

const r3 = (n: number) => Math.round(n * 1000) / 1000;

function progress() {
    let last = -1;
    return (f: number) => {
        const pct = Math.floor(f * 100);
        if (pct !== last && process.stderr.isTTY) process.stderr.write(`\rrendering ${pct}%`);
        last = pct;
    };
}

function report(r: RenderResult) {
    if (process.stderr.isTTY) process.stderr.write("\r");
    log(`rendered ${r.output}`);
    log(`  ${r.sourceDuration.toFixed(1)} s -> ${r.duration.toFixed(1)} s (cut ${r.removed.toFixed(1)} s), ${r.zooms} zooms, ${r.captions} captions, took ${r.seconds.toFixed(1)} s`);
}

/** A folder expands to the source videos in it (not our own renders). */
function videoFiles(path: string): string[] {
    if (!statSync(path).isDirectory()) return [path];
    return readdirSync(path)
        .filter(n => isVideoFile(join(path, n)) && !/\.(edited|preview)\.mp4$/.test(n) && !n.startsWith("."))
        .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
        .map(n => join(path, n));
}

function describeSequence(seq: SequenceSpec) {
    let total = 0;
    seq.items.forEach((item, i) => {
        const len = item.keep ? item.keep.reduce((n, r) => n + r.end - r.start, 0) : NaN;
        if (Number.isFinite(len)) total += len;
        const span = item.keep?.length ? `${item.keep[0]!.start.toFixed(1)}-${item.keep[item.keep.length - 1]!.end.toFixed(1)} s` : "whole clip";
        const match = item.match !== undefined ? `, match ${Math.round(item.match * 100)}%` : "";
        log(`  ${String(i + 1).padStart(2)}. ${(item.title ?? "").padEnd(18).slice(0, 18)} ${basename(item.input)}  ${span}${Number.isFinite(len) ? ` (${len.toFixed(1)} s)` : ""}${match}`);
    });
    log(`plan: ${seq.items.length} clips${total ? `, about ${total.toFixed(0)} s` : ""}`);
    if (seq.unmatched?.length) {
        log(`not found in any clip (${seq.unmatched.length}):`);
        for (const u of seq.unmatched) log(`  - ${u}`);
    }
}

let closeUi: (() => void) | undefined;

const version = () => (JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }).version;

async function main() {
    // Exit on these explicitly, so src/cleanup.ts gets its turn. As PID 1 in a container Node also
    // ignores them by default: `docker stop` would wait for its timeout and then SIGKILL.
    for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"] as const) {
        process.once(sig, () => { closeUi?.(); process.exit(closeUi ? 0 : 130); });
    }
    const { values: v, positionals } = parseArgs({ options: opts, allowPositionals: true, strict: true });
    const [cmd, arg] = positionals;
    if (v.help || !cmd) {
        process.stdout.write(HELP);
        return;
    }

    switch (cmd) {
        case "analyze": {
            const { file, analysis } = await doAnalyze(need(arg, "video"), v);
            log(`wrote ${file}`);
            if (v.json) process.stdout.write(JSON.stringify(analysis, null, 1) + "\n");
            break;
        }
        case "plan": {
            const input = need(arg, "video or analysis file");
            const analysisFile = input.endsWith(".analysis.json") ? input : sidecar(input, "analysis.json");
            const analysis = existsSync(analysisFile)
                ? (JSON.parse(readFileSync(analysisFile, "utf8")) as Analysis)
                : (await doAnalyze(input, v)).analysis;
            doPlan(analysisFile, analysis, v, v.output);
            break;
        }
        case "assemble":
        case "merge": {
            const videos = positionals.slice(1).flatMap(p => videoFiles(need(p, "videos or a folder")));
            if (!videos.length) throw new Error("no videos given. Usage: videoartifex assemble clip1.mp4 clip2.mp4 [--script script.md]");
            if (v.script) need(v.script, "script");
            const name = v.name ?? (v.script ? basename(v.script, extname(v.script)) : "sequence");
            const out = v.output ?? join(dirname(videos[0]!), `${name}.sequence.json`);
            const { sequence } = await assemble({
                ...planOptions(v),
                videos,
                script: v.script,
                out,
                minMatch: num(v["min-match"], "min-match"),
                noTranscript: v["no-transcript"] || (!v.script && v["no-captions"]),
                transcript: undefined,
                force: v.force,
                model: v.model,
                language: v.language,
                noiseDb: num(v.noise, "noise"),
                log,
            });
            writeFileSync(out, JSON.stringify(sequence, null, 2) + "\n");
            describeSequence(sequence);
            log(`wrote ${out}`);
            log(`review it (videoartifex ui shows it), then: videoartifex render "${out}" --preview`);
            break;
        }
        case "render": {
            const file = need(arg, "edit or sequence file");
            if (isSequence(JSON.parse(readFileSync(file, "utf8")))) {
                const r = await renderSequence(file, { preview: v.preview, output: v.output, onProgress: progress() });
                if (process.stderr.isTTY) process.stderr.write("\r");
                log(`rendered ${r.output}`);
                log(`  ${r.items} clips, ${r.duration.toFixed(1)} s, took ${r.seconds.toFixed(1)} s`);
                if (v.json) process.stdout.write(JSON.stringify(r) + "\n");
                break;
            }
            const r = await render(file, { preview: v.preview, output: v.output, onProgress: progress() });
            report(r);
            if (v.json) process.stdout.write(JSON.stringify(r) + "\n");
            break;
        }
        case "auto": {
            const video = need(arg, "video");
            const { file, analysis } = await doAnalyze(video, v);
            const editFile = doPlan(file, analysis, v);
            const r = await render(editFile, { preview: v.preview, output: v.output, onProgress: progress() });
            report(r);
            break;
        }
        case "convert": {
            const video = resolve(need(arg, "video"));
            const name = join(dirname(video), `${basename(video, extname(video))}-converted`);
            let output = v.output ?? `${name}.mp4`;
            if (!v.output) for (let i = 2; existsSync(output); i++) output = `${name}-${i}.mp4`;
            const r = await render(plainEdit(video), { output, onProgress: progress() });
            report(r);
            if (v.json) process.stdout.write(JSON.stringify(r) + "\n");
            break;
        }
        case "beats": {
            const video = need(arg, "video");
            const b = await getBeats(video, v.force);
            const from = num(v.from, "from");
            const to = num(v.to, "to");
            log(`tempo ${b.tempo} BPM (a beat every ${(60 / b.tempo).toFixed(3)} s), ${b.beats.length} beats`);
            let shown = b.beats;
            if (from !== undefined || to !== undefined) {
                const s = from !== undefined ? snapToBeat(b, from) : 0;
                const e = to !== undefined ? snapToBeat(b, to) : Infinity;
                if (from !== undefined) log(`--from ${from} -> beat at ${s}`);
                if (to !== undefined) log(`--to ${to} -> beat at ${e}`);
                if (e > s && Number.isFinite(e)) log(`snapped range ${s}-${e} s: ${(e - s).toFixed(2)} s, ${b.beats.filter(x => x.t >= s && x.t < e).length} beats`);
                // A second either side, so the neighbours are there to choose from.
                shown = b.beats.filter(x => x.t >= s - 1 && x.t <= e + 1);
            }
            if (v.json) process.stdout.write(JSON.stringify({ tempo: b.tempo, beats: shown }) + "\n");
            else for (const x of shown) process.stdout.write(`${x.t.toFixed(3).padStart(8)}  ${x.strength.toFixed(2)}  ${"#".repeat(Math.round(x.strength * 20))}\n`);
            break;
        }
        case "trim": {
            const video = need(arg, "video");
            let from = num(v.from, "from");
            let to = num(v.to, "to");
            if (from === undefined || to === undefined) throw new Error("--from and --to are required, e.g. videoartifex trim clip.mp4 --from 9.5 --to 12.8");
            if (v.beats) {
                const b = await getBeats(video, v.force);
                [from, to] = [snapToBeat(b, from), snapToBeat(b, to)];
                log(`snapped to beats: ${from}-${to} s`);
            }
            if (!(to > from)) throw new Error(`the range ${from}-${to} s is empty`);
            if (v.output && isVideoName(v.output)) {
                // A new clip, not an edit: render from a throwaway edit file. Leaving one next to
                // the clip as <clip>.edit.json would read as the clip's own edit.
                const { dir: tmp, remove } = tempDir("videoartifex-trim-");
                try {
                    const editFile = join(tmp, "trim.edit.json");
                    writeFileSync(editFile, JSON.stringify({ version: 1, input: resolve(video), keep: [{ start: r3(from), end: r3(to) }] }));
                    report(await render(editFile, { output: v.output, onProgress: progress() }));
                } finally {
                    remove();
                }
                break;
            }
            const out = resolve(v.output ?? sidecar(video, "edit.json"));
            // An existing edit keeps its zooms, captions and output settings; only the kept range changes.
            const spec = existsSync(out)
                ? (JSON.parse(readFileSync(out, "utf8")) as Record<string, unknown>)
                : { version: 1, input: relative(dirname(out), resolve(video)) };
            spec.keep = [{ start: r3(from), end: r3(to) }];
            validateSpec(spec);
            writeFileSync(out, JSON.stringify(spec, null, 2) + "\n");
            log(`keep ${r3(from)}-${r3(to)} s (${(to - from).toFixed(2)} s); wrote ${out}`);
            log(`render it: videoartifex render "${out}"`);
            break;
        }
        case "frames": {
            if (!v.at) throw new Error("--at is required, e.g. --at 3,7.5");
            const at = v.at.split(",").map(s => num(s.trim(), "at")!);
            const files = await snapshot(need(arg, "video"), { at, grid: v.grid, outDir: v.output, width: num(v.width, "width") });
            for (const f of files) process.stdout.write(f + "\n");
            break;
        }
        case "validate": {
            const file = need(arg, "edit or sequence file");
            if (isSequence(JSON.parse(readFileSync(file, "utf8")))) {
                const seq = loadSequence(file);
                log(`${basename(file)} is valid: ${seq.items.length} clips`);
                break;
            }
            const spec = loadSpec(file);
            log(`${basename(arg!)} is valid: ${spec.keep?.length ?? "all"} kept ranges, ${spec.zooms?.length ?? 0} zooms, captions ${spec.captions ? "on" : "off"}`);
            break;
        }
        case "ui": {
            const dir = arg ?? ".";
            if (!existsSync(dir)) throw new Error(`${dir} not found`);
            checkFfmpeg();
            const port = num(v.port, "port") ?? DEFAULT_PORT;
            const { url, close, describe } = await startUi({ dir, port, host: v.host, log }).catch((e: NodeJS.ErrnoException) => {
                throw e.code === "EADDRINUSE" ? new Error(`port ${port} is in use; pick another with --port`) : e;
            });
            closeUi = close;
            process.once("uncaughtException", e => {
                log(`crashed: ${describe(e)}`);
                process.exit(1);
            });
            log(`VideoArtifex ${version()} UI for ${resolve(dir)}`);
            log(`open ${url}  (Ctrl+C to stop)`);
            break;
        }
        case "doctor": {
            const { version, filters } = checkFfmpeg();
            log(`ffmpeg: ${version}`);
            const needed = ["perspective", "subtitles", "silencedetect", "drawgrid", "asetnsamples"];
            const missing = needed.filter(f => !filters.has(f));
            log(missing.length ? `  missing filters: ${missing.join(", ")} (install a full ffmpeg build)` : "  filters: ok");
            if (ffmpegMajor(version) > 0 && ffmpegMajor(version) < 6) log("  ffmpeg 6 or newer is recommended");
            const uv = spawnSync("uv", ["--version"], { encoding: "utf8" }).stdout?.trim();
            // Same order the helpers use: a python3 that has the module wins over uv.
            const how = (module: string) => {
                const p = pythonFor(module);
                return p === "python3" ? `python3 with ${module}` : p === "uv" ? `${uv}, ${module} installs on first use` : null;
            };
            log(`transcription: ${how("faster-whisper") ?? "unavailable: install uv or `pip install faster-whisper`, or pass --transcript"}`);
            log(`beat detection: ${how("librosa") ?? "unavailable: install uv or `pip install librosa`"}`);
            break;
        }
        default:
            throw new Error(`unknown command "${cmd}". Run videoartifex --help.`);
    }
}

main().catch((e: Error) => {
    if (process.stderr.isTTY) process.stderr.write("\n");
    log(`error: ${e.message}`);
    process.exit(1);
});
