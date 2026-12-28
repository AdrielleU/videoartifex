import { readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, join, resolve } from "node:path";
import { buildAss, groupCues, shiftWords, wordsToOutput } from "./captions.ts";
import { tempDir } from "./cleanup.ts";
import { loadTranscript } from "./analyze/transcribe.ts";
import { checkFfmpeg, ffmpegMajor, probe, run, runToFile } from "./ffmpeg.ts";
import { SpecError, validateSpec, type EditSpec } from "./spec.ts";
import type { KeptSettings } from "./plan.ts";
import { buildTimeline, outputDuration, selectExpr, type Segment } from "./timeline.ts";
import { fillView, zoomFilter, zoomsToOutput, type OutputZoom } from "./zoom.ts";

const AUDIO_RATE = 48000;

export interface RenderOptions {
    /** Fast 540p draft for checking an edit. */
    preview?: boolean;
    output?: string;
    onProgress?: (fraction: number) => void;
    /**
     * Render a piece of a sequence: stereo PCM audio in Matroska (silence if
     * the source has none), so pieces join without gaps and the audio is
     * encoded once at the end.
     */
    intermediate?: boolean;
    /** The filters for `normalize`, when they are measured over more than this piece. */
    evenOut?: () => Promise<string[]>;
    /** Zooms already placed on the output timeline, for a piece of a sequence whose zoom goes on in the next piece. */
    placedZooms?: OutputZoom[];
}

export interface RenderResult {
    output: string;
    duration: number;
    sourceDuration: number;
    /** Seconds removed by cuts. */
    removed: number;
    zooms: number;
    captions: number;
    seconds: number;
}

export function loadSpec(file: string): EditSpec {
    let data: unknown;
    try {
        data = JSON.parse(readFileSync(file, "utf8"));
    } catch (e) {
        throw new SpecError(`${file}: ${(e as Error).message}`);
    }
    return validateSpec(data);
}

/** What a fresh plan keeps of an existing edit: the settings it doesn't plan itself. Nothing without a usable edit. */
export function keptSettings(editFile: string): KeptSettings {
    try {
        const { audio, output, focus } = loadSpec(editFile);
        return { ...(output ? { output } : {}), ...(focus ? { focus } : {}), ...(audio ? { audio } : {}) };
    } catch {
        return {};
    }
}

const even = (v: number) => Math.max(2, Math.round(v / 2) * 2);

/** Frame rate that divides 48 kHz evenly, so audio cuts land exactly on frame edges. */
export function pickFps(requested: number | undefined, source: number, preview: boolean): number {
    if (requested !== undefined) {
        if (AUDIO_RATE % requested !== 0) throw new SpecError(`output.fps ${requested} isn't supported; use 24, 25, 30, 50 or 60`);
        return requested;
    }
    const fps = [24, 25, 30, 50, 60].reduce((best, f) => (Math.abs(f - source) < Math.abs(best - source) ? f : best), 30);
    return preview ? Math.min(fps, 30) : fps;
}

export function defaultOutputPath(input: string, preview: boolean): string {
    const ext = extname(input);
    return join(dirname(input), `${basename(input, ext)}.${preview ? "preview" : "edited"}.mp4`);
}

/** The edit of a video nobody edited: all of it, as it is. */
export const plainEdit = (video: string) => ({ spec: { version: 1, input: basename(video), captions: false } satisfies EditSpec as EditSpec, base: dirname(video) });

/** Renders an edit file, or an edit that has no file with the folder its names are in. */
export async function render(edit: string | { spec: EditSpec; base: string }, opts: RenderOptions = {}): Promise<RenderResult> {
    const began = Date.now();
    const { spec, base } = typeof edit === "string" ? { spec: loadSpec(edit), base: dirname(resolve(edit)) } : edit;
    const input = resolve(base, spec.input);
    const preview = !!opts.preview;
    const output = resolve(opts.output ?? (spec.output?.path && !preview ? resolve(base, spec.output.path) : defaultOutputPath(input, preview)));
    if (output === input) throw new SpecError("output would overwrite the input video");

    checkFfmpeg();
    const media = probe(input);
    const fps = pickFps(spec.output?.fps, media.fps, preview);
    const segments = buildTimeline(spec.keep, media.duration, fps);
    if (segments.length === 0) throw new SpecError("nothing left to render: every kept range is empty or past the end of the video");
    const duration = outputDuration(segments);

    // Output frame: the requested size, else the source size; previews are 540p.
    let width = spec.output?.width ?? media.width;
    let height = spec.output?.height ?? media.height;
    if (preview) {
        const k = Math.min(1, 540 / Math.min(width, height));
        width *= k;
        height *= k;
    }
    width = even(width);
    height = even(height);
    // The video is fit inside the frame, or covers it and is cropped ("fill").
    const fill = spec.output?.fit === "fill";
    const fit = (fill ? Math.max : Math.min)(width / media.width, height / media.height);
    const vw = even(media.width * fit);
    const vh = even(media.height * fit);
    const view = fill ? fillView({ width: vw, height: vh }, { width, height }, spec.focus) : undefined;
    // Whole pixel pairs, as the colour planes have half the size; the zoom starts from the same spot.
    const crop = view && { x: Math.round(view.left * vw / 2) * 2, y: Math.round(view.top * vh / 2) * 2 };
    if (view && crop) { view.left = crop.x / vw; view.top = crop.y / vh; }

    const zooms = opts.placedZooms ?? zoomsToOutput(spec.zooms ?? [], segments);
    const audioOffset = spec.audio?.offset ?? 0;
    if (media.hasAudio && Math.abs(audioOffset) >= media.duration) {
        throw new Error(`audio.offset moves the sound by ${audioOffset} s, past the end of the video (${media.duration.toFixed(1)} s)`);
    }
    const { dir: tmp, remove } = tempDir("videoartifex-");
    try {
        let captionCount = 0;
        let assFile: string | null = null;
        if (spec.captions) {
            const transcript = loadTranscript(resolve(base, spec.captions.transcript));
            const cues = groupCues(
                wordsToOutput(shiftWords(transcript.words, audioOffset), segments),
                spec.captions.maxWords ?? 4,
                spec.captions.maxChars ?? 28,
            );
            captionCount = cues.length;
            assFile = "captions.ass";
            writeFileSync(join(tmp, assFile), buildAss(cues, spec.captions, width, height));
        }

        const intermediate = !!opts.intermediate;
        const graphFile = join(tmp, "graph.txt");
        const sound: SoundInput = { segments, fps, stereo: intermediate, audioOffset };
        if (media.hasAudio) {
            const { normalize, volume } = spec.audio ?? {};
            const evenOut = normalize && volume !== 0 ? await (opts.evenOut?.() ?? measureEvenOut(input, sound)) : [];
            sound.audioLevel = levelFilters(volume, evenOut);
        }
        const copyPicture = !preview && !intermediate && !!media.plainH264 && pictureUnchanged(spec, segments, media.duration, fps);
        const copySound = copyPicture && !!media.plainAac && !soundChanged(spec);
        const graph = copyPicture ? audioChain(sound) : buildGraph({ ...sound, interlaced: media.interlaced, vw, vh, crop, width, height, zoom: zoomFilter(zooms, fps, view), assFile, hasAudio: media.hasAudio });
        const audio = media.hasAudio || intermediate;
        writeFileSync(graphFile, graph);

        const args = [
            "-y", "-i", input,
            ...(copySound || (copyPicture && !audio) ? [] : graphArgs(graphFile)),
            "-map", copyPicture ? "0:v:0" : "[v]",
            ...(copySound ? ["-map", "0:a:0", "-c:a", "copy"] : audio ? ["-map", "[a]", ...(intermediate ? ["-c:a", "pcm_s16le"] : ["-c:a", "aac", "-b:a", "160k"])] : []),
            ...(copyPicture ? ["-c:v", "copy"] : [
                "-c:v", "libx264",
                "-preset", preview ? "ultrafast" : "veryfast",
                "-crf", String(preview ? 28 : spec.output?.crf ?? 20),
                "-pix_fmt", "yuv420p",
                "-r", String(fps),
            ]),
            ...(intermediate ? [] : ["-movflags", "+faststart"]),
        ];
        // Subtitles are referenced relative to the temp dir, which avoids
        // escaping drive letters and colons inside the filter graph.
        await runToFile(args, output, { duration, onProgress: opts.onProgress, cwd: tmp });

        return {
            output,
            duration,
            sourceDuration: media.duration,
            removed: Math.max(0, media.duration - duration),
            zooms: zooms.length,
            captions: captionCount,
            seconds: (Date.now() - began) / 1000,
        };
    } finally {
        remove();
    }
}

/**
 * True when the edit changes nothing, or only the sound. The picture is then
 * copied: a long recording is done in a fraction of the time, with no loss.
 */
export function pictureUnchanged(spec: EditSpec, segments: Segment[], duration: number, fps: number): boolean {
    const { path: _, ...output } = spec.output ?? {};
    const whole = segments.length === 1 && segments[0]!.start === 0 && duration - segments[0]!.end < 2 / fps;
    return whole && !spec.zooms?.length && !spec.captions && !spec.focus && !Object.keys(output).length;
}

const soundChanged = ({ audio }: EditSpec) => !!audio && (!!audio.offset || (audio.volume ?? 1) !== 1 || !!audio.normalize);

/** What becomes of the source's sound. */
export interface SoundInput {
    segments: Segment[];
    fps: number;
    /** Force 48 kHz stereo audio, with silence when the source has none. */
    stereo?: boolean;
    /** Seconds the sound is moved against the picture; positive plays it later. */
    audioOffset?: number;
    /** Filters for volume and even loudness. */
    audioLevel?: string[];
}

export interface GraphInput extends SoundInput {
    interlaced?: boolean;
    /** Size of the fitted picture. */
    vw: number;
    vh: number;
    /** When filling: where the output frame sits in the larger picture. */
    crop?: { x: number; y: number };
    /** Size of the output frame. */
    width: number;
    height: number;
    zoom: string | null;
    assFile: string | null;
    hasAudio: boolean;
}

/** Reads a filter graph from a file, as one with many cuts is too long for the command line. */
function graphArgs(file: string): string[] {
    const major = ffmpegMajor(checkFfmpeg().version);
    return major >= 7 || major === 0 ? ["-/filter_complex", file] : ["-filter_complex_script", file];
}

/** Moves the sound on the source timeline, before the cuts, without changing its length for them. */
function shiftFilters(offset: number): string[] {
    const n = Math.round(Math.abs(offset) * AUDIO_RATE);
    if (!n) return [];
    return offset > 0
        ? [`adelay=delays=${n}S:all=1`]
        : [`atrim=start_sample=${n}`, "asetpts=PTS-STARTPTS", `apad=pad_len=${n}`];
}

/** Loudness common for online video, in LUFS. */
const TARGET_LUFS = -14;
/** Anything quieter than this as a whole is room noise, not a quiet voice, and is left alone. */
const NOISE_LUFS = -50;

/**
 * Holds peaks under -3.1 dB. At four times the rate it also catches the peaks
 * between samples. The rest of the way to -1 dB is for the AAC encoder, which
 * added up to 2 dB to a loud voice at volume 4 (more only in its first 0.02 s,
 * when the sound starts at full level).
 */
const LIMITER = ["aresample=192000", "alimiter=limit=0.7:level=0:latency=1", `aresample=${AUDIO_RATE}`];

/**
 * Even loudness is a gain to the target, dynaudnorm to lift quiet stretches,
 * and a second gain to land on the target, each from a measurement of the cut
 * sound. Measured against loudnorm on made-up voices: one pass of loudnorm
 * missed the target by up to 2.4 LU and lifted the noise in pauses 4 to 6 dB
 * more than the voice; two passes left stretches 26 dB apart. This lands within
 * 0.2 LU, keeps the exact length, and dynaudnorm's threshold (t) leaves pauses
 * alone as long as their noise is about 16 dB or more below the voice.
 */
const EVEN_OUT = "dynaudnorm=f=500:g=5:p=0.9:r=0.2:m=6:t=0.07:b=1";

/** The filters for `normalize`. `measure` gives the loudness of the cut sound with the given filters. */
export async function evenOutFilters(measure: (filters: string[]) => Promise<number>): Promise<string[]> {
    const toTarget = (lufs: number) => `volume=${(TARGET_LUFS - lufs).toFixed(2)}dB`;
    const loudness = await measure([]);
    if (loudness <= NOISE_LUFS) return [];
    const evened = [toTarget(loudness), EVEN_OUT];
    return [...evened, toTarget(await measure(evened)), ...LIMITER];
}

export async function measureEvenOut(input: string, sound: SoundInput): Promise<string[]> {
    const { dir, remove } = tempDir("videoartifex-sound-");
    try {
        const file = join(dir, "graph.txt");
        return await evenOutFilters(async audioLevel => {
            writeFileSync(file, audioChain({ ...sound, audioLevel }, ["ebur128=framelog=verbose"]));
            return integratedLoudness(await run(["-i", input, ...graphArgs(file), "-map", "[a]", "-f", "null", "-"]));
        });
    } finally {
        remove();
    }
}

/** The filters for the volume, after those that even out the loudness. */
export function levelFilters(volume = 1, evenOut: string[] = []): string[] {
    return [...evenOut, ...(volume !== 1 ? [`volume=${volume}`] : []), ...(volume > 1 ? LIMITER : [])];
}

/** Integrated loudness in LUFS from ebur128's summary; -70 for silence or less than 0.4 s of sound. */
function integratedLoudness(log: string): number {
    const m = /I:\s+(-?[\d.]+) LUFS/.exec(log.slice(log.lastIndexOf("Summary:")));
    return m ? Number(m[1]) : -Infinity;
}

/**
 * One pass, no per-segment branches: `select` keeps frames inside kept
 * segments and the timestamps are rebuilt from the frame count, so memory
 * stays flat however many cuts there are. Audio is chopped into blocks of
 * exactly one frame so `aselect` cuts on the same edges as the video.
 */
export function buildGraph(g: GraphInput): string {
    const sel = selectExpr(g.segments, g.fps);
    const video = [
        ...(g.interlaced ? ["bwdif=mode=send_frame"] : []),
        // From the start of the file, not of the picture: a stream that starts later stays that much later.
        `fps=${g.fps}:start_time=0`,
        `select='${sel}'`,
        `setpts=N/${g.fps}/TB`,
        `scale=${g.vw}:${g.vh}:flags=bicubic`,
        "setsar=1",
        ...(g.zoom ? [g.zoom] : []),
        ...(g.crop ? [`crop=${g.width}:${g.height}:${g.crop.x}:${g.crop.y}`] : g.vw !== g.width || g.vh !== g.height ? [`pad=${g.width}:${g.height}:(ow-iw)/2:(oh-ih)/2:color=black`] : []),
        ...(g.assFile ? [`subtitles=filename=${g.assFile}`] : []),
        "format=yuv420p",
    ];
    const chains = [`[0:v]${video.join(",")}[v]`];
    if (g.hasAudio) chains.push(audioChain(g));
    else if (g.stereo) chains.push(`anullsrc=r=${AUDIO_RATE}:cl=stereo,atrim=end_sample=${soundLength(g)},aformat=sample_fmts=s16[a]`);
    return chains.join(";\n");
}

const soundLength = (g: SoundInput) => Math.round(outputDuration(g.segments) * AUDIO_RATE);

/**
 * The level is set before the cuts: dynaudnorm and the limiter look at what is
 * around each moment, and this way both halves of a split clip sound as before.
 */
function audioChain(g: SoundInput, after: string[] = []): string {
    const samples = soundLength(g);
    const audio = [
        `aresample=${AUDIO_RATE}:async=1:first_pts=0`,
        ...shiftFilters(g.audioOffset ?? 0),
        // Stereo first: where ffmpeg would put that step by itself differs between measuring and rendering.
        ...(g.audioLevel?.length && g.stereo ? ["aformat=channel_layouts=stereo"] : []),
        ...(g.audioLevel ?? []),
        `asetnsamples=n=${AUDIO_RATE / g.fps}:p=0`,
        `aselect='${selectExpr(g.segments, g.fps)}'`,
        "asetpts=N/SR/TB",
    ];
    // Pieces of a sequence get sound for exactly their own length, also where the source's sound ends early.
    if (g.stereo) audio.push(`aformat=sample_fmts=s16:sample_rates=${AUDIO_RATE}:channel_layouts=stereo`, `apad=whole_len=${samples}`, `atrim=end_sample=${samples}`);
    return `[0:a]${[...audio, ...after].join(",")}[a]`;
}
