import { spawn, spawnSync } from "node:child_process";
import { renameSync, rmSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { onExit } from "./cleanup.ts";

export const FFMPEG = process.env.VIDEOARTIFEX_FFMPEG ?? "ffmpeg";
export const FFPROBE = process.env.VIDEOARTIFEX_FFPROBE ?? "ffprobe";

export class FfmpegError extends Error { }

export interface MediaInfo {
    duration: number;
    width: number;
    height: number;
    fps: number;
    hasAudio: boolean;
    /** The picture is H.264 as players expect it, so it can go into an MP4 without encoding it again. */
    plainH264?: boolean;
    /** The sound is AAC in a file an MP4 can take it from as it is. */
    plainAac?: boolean;
    /** Every picture holds two moments in alternating lines, as on old camcorders, DVDs and TV. */
    interlaced?: boolean;
    /** Recording time from the file's metadata, when present (ISO 8601). */
    created?: string;
}

/** Fails with install instructions if ffmpeg is missing or lacks what we need. */
export function checkFfmpeg(): { version: string; filters: Set<string> } {
    const v = spawnSync(FFMPEG, ["-hide_banner", "-version"], { encoding: "utf8" });
    if (v.error || v.status !== 0) {
        throw new FfmpegError(
            "ffmpeg not found. Install it (macOS: `brew install ffmpeg`, Ubuntu/Debian: `sudo apt install ffmpeg`, " +
            "Windows: `winget install ffmpeg`) or set VIDEOARTIFEX_FFMPEG to its path.",
        );
    }
    const f = spawnSync(FFMPEG, ["-hide_banner", "-filters"], { encoding: "utf8" });
    const filters = new Set(
        f.stdout.split("\n").map(l => l.trim().split(/\s+/)[1]).filter((x): x is string => !!x),
    );
    return { version: v.stdout.split("\n")[0] ?? "", filters };
}

export function requireFilters(names: string[]) {
    const { filters } = checkFfmpeg();
    const missing = names.filter(n => !filters.has(n));
    if (missing.length) {
        throw new FfmpegError(`Your ffmpeg build lacks: ${missing.join(", ")}. Install a full build (e.g. from ffmpeg.org/download.html).`);
    }
}

const lengths = new Map<string, number>();

/** The length of a file that doesn't say it, such as a recording made by a browser: the time of its last picture. */
function lastFrame(file: string): number {
    const { size, mtimeMs } = statSync(file);
    const key = `${file} ${size} ${mtimeMs}`;
    let length = lengths.get(key);
    if (length === undefined) {
        const r = spawnSync(FFMPEG, ["-hide_banner", "-nostdin", "-v", "error", "-progress", "pipe:1", "-i", file, "-map", "0:v:0", "-c", "copy", "-f", "null", "-"], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
        length = Number([...(r.stdout ?? "").matchAll(/out_time_us=(\d+)/g)].at(-1)?.[1] ?? 0) / 1e6;
        lengths.set(key, length);
    }
    return length;
}

export function probe(file: string): MediaInfo {
    const r = spawnSync(FFPROBE, [
        "-v", "error", "-print_format", "json", "-show_format", "-show_streams", file,
    ], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
    if (r.error) throw new FfmpegError(`ffprobe not found (set VIDEOARTIFEX_FFPROBE): ${r.error.message}`);
    if (r.status !== 0) throw new FfmpegError(`ffprobe failed on ${file}: ${r.stderr.trim()}`);
    const data = JSON.parse(r.stdout) as {
        format?: { format_name?: string; duration?: string; tags?: { creation_time?: string } };
        streams?: { codec_type?: string; codec_name?: string; start_time?: string; pix_fmt?: string; width?: number; height?: number; avg_frame_rate?: string; r_frame_rate?: string; duration?: string; field_order?: string; sample_aspect_ratio?: string; side_data_list?: { rotation?: number }[] }[];
    };
    const video = data.streams?.find(s => s.codec_type === "video");
    if (!video?.width || !video.height) throw new FfmpegError(`${file} has no video stream`);
    // Phones store upright videos lying down with a "turn this" tag. ffmpeg and browsers turn them
    // before anything else sees the picture, so the size that counts is the turned one.
    const turned = Math.abs(video.side_data_list?.find(d => d.rotation !== undefined)?.rotation ?? 0) % 180 === 90;
    const rate = (s?: string) => {
        const [a, b] = (s ?? "").split("/").map(Number);
        return a && b ? a / b : 0;
    };
    const fps = rate(video.avg_frame_rate) || rate(video.r_frame_rate) || 30;
    const duration = Number(data.format?.duration ?? video.duration ?? 0) || lastFrame(file);
    // DVDs and camcorders store pictures squeezed, with a note how wide a pixel is shown.
    const [sw, sh] = (video.sample_aspect_ratio ?? "").split(":").map(Number);
    const width = sw && sh ? Math.round(video.width * sw / sh) : video.width;
    // Only from these can the pieces go into an MP4 as they are: the others may lack the times it needs.
    const plain = /mp4|matroska/.test(data.format?.format_name ?? "");
    // What starts later than the file would keep that as a mere note, which not every program reads.
    const atStart = (s: { start_time?: string }) => Math.abs(Number(s.start_time) || 0) < 0.1;
    const audio = data.streams?.find(s => s.codec_type === "audio");
    if (!(duration > 0)) throw new FfmpegError(`Couldn't read the duration of ${file}`);
    return {
        duration,
        width: turned ? video.height : width,
        height: turned ? width : video.height,
        fps,
        hasAudio: !!audio,
        ...(/^(tt|bb|tb|bt)$/.test(video.field_order ?? "") ? { interlaced: true } : {}),
        ...(plain && audio?.codec_name === "aac" && atStart(audio) ? { plainAac: true } : {}),
        ...(plain && atStart(video) && video.codec_name === "h264" && /^yuvj?420p$/.test(video.pix_fmt ?? "") ? { plainH264: true } : {}),
        ...(data.format?.tags?.creation_time ? { created: data.format.tags.creation_time } : {}),
    };
}

/** Reads sound from the start of the file: where the sound starts later than the picture, silence comes first. */
export const FROM_START = ["-af", "aresample=async=1:first_pts=0"];

export interface RunOptions {
    /** Output duration in seconds, to report progress. */
    duration?: number;
    onProgress?: (fraction: number) => void;
    /** Working directory for ffmpeg; relative paths in filter graphs resolve here. */
    cwd?: string;
}

/** Runs ffmpeg, resolving with stderr. Rejects with the last stderr lines on failure. */
export function run(args: string[], opts: RunOptions = {}): Promise<string> {
    return new Promise((resolve, reject) => {
        const full = ["-hide_banner", "-nostdin", ...(opts.onProgress ? ["-progress", "pipe:1", "-nostats"] : []), ...args];
        const p = spawn(FFMPEG, full, { stdio: ["ignore", "pipe", "pipe"], cwd: opts.cwd });
        const ended = onExit(() => p.kill("SIGKILL"));
        let stderr = "";
        p.stderr.on("data", d => {
            stderr += d;
            if (stderr.length > 4_000_000) stderr = stderr.slice(-2_000_000);
        });
        p.stdout.on("data", (d: Buffer) => {
            if (!opts.onProgress || !opts.duration) return;
            const m = /out_time_us=(\d+)/g;
            let last: RegExpExecArray | null = null;
            for (let x = m.exec(d.toString()); x; x = m.exec(d.toString())) last = x;
            if (last) opts.onProgress(Math.min(1, Number(last[1]) / 1e6 / opts.duration));
        });
        p.on("error", e => reject(new FfmpegError(`couldn't start ffmpeg: ${e.message}`)));
        p.on("close", code => {
            ended();
            if (code === 0) resolve(stderr);
            else reject(new FfmpegError(`ffmpeg exited with ${code}:\n${stderr.trim().split("\n").slice(-15).join("\n")}`));
        });
    });
}

/**
 * Runs ffmpeg writing to `output`, which only appears once it is complete: a
 * failed or broken-off render never damages an earlier one of the same name.
 */
export async function runToFile(args: string[], output: string, opts: RunOptions = {}): Promise<void> {
    const partial = join(dirname(output), `.partial-${basename(output)}`);
    const clear = () => rmSync(partial, { force: true });
    const done = onExit(clear);
    try {
        await run([...args, partial], opts);
        renameSync(partial, output);
    } finally {
        done();
        clear();
    }
}

/** Runs ffmpeg and streams raw stdout chunks to `onData`. */
export function runRaw(args: string[], onData: (chunk: Buffer) => void): Promise<void> {
    return new Promise((resolve, reject) => {
        const p = spawn(FFMPEG, ["-hide_banner", "-nostdin", "-v", "error", ...args], { stdio: ["ignore", "pipe", "pipe"] });
        const ended = onExit(() => p.kill("SIGKILL"));
        let stderr = "";
        p.stderr.on("data", d => (stderr += d));
        p.stdout.on("data", onData);
        p.on("error", e => reject(new FfmpegError(`couldn't start ffmpeg: ${e.message}`)));
        p.on("close", code => {
            ended();
            if (code === 0) resolve();
            else reject(new FfmpegError(`ffmpeg exited with ${code}: ${stderr.trim()}`));
        });
    });
}

/** Major version number, or 0 if unknown. */
export function ffmpegMajor(versionLine: string): number {
    const m = /version n?(\d+)\./.exec(versionLine);
    return m ? Number(m[1]) : 0;
}
