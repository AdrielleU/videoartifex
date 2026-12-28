import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, join, resolve } from "node:path";
import { sidecar } from "./analyze/index.ts";
import { tempDir } from "./cleanup.ts";
import { probe, runToFile } from "./ffmpeg.ts";
import { loadSpec, measureEvenOut, pickFps, render } from "./render.ts";
import { itemFromEdit, zoomsInSequence } from "./splice.ts";
import { SpecError, validateSequence, type EditSpec, type Range, type SequenceSpec } from "./spec.ts";
import { buildTimeline } from "./timeline.ts";

export interface SequenceRenderOptions {
    preview?: boolean;
    output?: string;
    onProgress?: (fraction: number) => void;
}

export interface SequenceRenderResult {
    output: string;
    duration: number;
    items: number;
    seconds: number;
}

export function loadSequence(file: string): SequenceSpec {
    let data: unknown;
    try {
        data = JSON.parse(readFileSync(file, "utf8"));
    } catch (e) {
        throw new SpecError(`${file}: ${(e as Error).message}`);
    }
    return validateSequence(data);
}

/** `tutorial.sequence.json` -> `tutorial`. */
export function sequenceStem(file: string): string {
    return basename(file).replace(/\.sequence\.json$/, "").replace(/\.json$/, "");
}

export function sequenceOutputPath(file: string, preview: boolean): string {
    return join(dirname(resolve(file)), `${sequenceStem(file)}.${preview ? "preview" : "edited"}.mp4`);
}

/** The edit file for one item, with absolute paths so it renders from anywhere. */
export function itemEdit(seq: SequenceSpec, index: number, base: string, size: { width: number; height: number; fps: number }): EditSpec {
    const item = seq.items[index]!;
    const input = resolve(base, item.input);
    const transcript = sidecar(input, "transcript.json");
    return {
        version: 1,
        input,
        ...(item.keep ? { keep: item.keep } : {}),
        ...(item.zooms ? { zooms: item.zooms } : {}),
        ...(item.audio ? { audio: item.audio } : {}),
        ...(item.focus ? { focus: item.focus } : {}),
        captions: seq.captions && existsSync(transcript) ? { ...seq.captions, transcript } : false,
        output: { ...size, ...(seq.output?.crf ? { crf: seq.output.crf } : {}), ...(seq.output?.fit ? { fit: seq.output.fit } : {}) },
    };
}

/**
 * Joins videos whole, in the given order, without analyzing them. A video with
 * an edit of its own (`<name>.edit.json`) brings its cuts, zooms and sound
 * settings; the first edits also set the caption style and the output size.
 * `ignored` names the edits that could not be used, and why.
 */
export function combine(dir: string, videos: string[]): { sequence: SequenceSpec; ignored: string[] } {
    const ignored: string[] = [];
    const edits = videos.map(name => {
        const video = resolve(dir, name);
        const file = sidecar(video, "edit.json");
        if (!existsSync(file)) return null;
        try {
            const spec = loadSpec(file);
            // `clip-beat.edit.json` may be the edit that made clip-beat.mp4 from another video.
            return resolve(dirname(file), spec.input) === video ? spec : null;
        } catch (e) {
            ignored.push(`${basename(file)}: ${(e as Error).message}`);
            return null;
        }
    });
    const captions = edits.map(e => e?.captions).find(c => !!c);
    const { transcript: _, ...style } = captions || { transcript: "" };
    const { path: __, ...output } = edits[0]?.output ?? {};
    const sequence: SequenceSpec = {
        version: 1,
        kind: "sequence",
        captions: captions ? style : false,
        ...(Object.keys(output).length ? { output } : {}),
        items: videos.map((name, i) => itemFromEdit(name, basename(name, extname(name)), edits[i])),
    };
    return { sequence: validateSequence(sequence), ignored };
}

/** The ranges in order, with those that overlap as one. */
function joinRanges(ranges: Range[]): Range[] {
    const out: Range[] = [];
    for (const { start, end } of [...ranges].sort((a, b) => a.start - b.start)) {
        const last = out.at(-1);
        if (last && start <= last.end) last.end = Math.max(last.end, end);
        else out.push({ start, end });
    }
    return out;
}

/**
 * Renders each item on its own (same size, frame rate and audio format),
 * then joins them. Video is copied at the join; audio stays PCM until the
 * end and is encoded once, so there are no gaps between items.
 */
export async function renderSequence(file: string, opts: SequenceRenderOptions = {}): Promise<SequenceRenderResult> {
    const began = Date.now();
    const seq = loadSequence(file);
    const base = dirname(resolve(file));
    const preview = !!opts.preview;
    const output = resolve(opts.output ?? (seq.output?.path && !preview ? resolve(base, seq.output.path) : sequenceOutputPath(file, preview)));
    const inputs = seq.items.map(i => resolve(base, i.input));
    if (inputs.includes(output)) throw new SpecError("output would overwrite one of the inputs");
    for (const i of inputs) if (!existsSync(i)) throw new SpecError(`${i} not found`);

    // Every item renders at the first item's size unless the sequence sets one.
    const first = probe(inputs[0]!);
    const size = {
        width: seq.output?.width ?? first.width,
        height: seq.output?.height ?? first.height,
        fps: pickFps(seq.output?.fps, first.fps, preview),
    };

    const { dir: tmp, remove } = tempDir("videoartifex-seq-");
    try {
        const parts: { file: string; duration: number }[] = [];
        let duration = 0;
        const lengths = new Map(inputs.map(i => [i, probe(i).duration]));
        const placed = seq.items.map((item, i) => ({ input: inputs[i]!, zooms: item.zooms, segments: buildTimeline(item.keep, lengths.get(inputs[i]!)!, size.fps) }));
        // One measurement for all pieces of a video, so that the halves of a split clip keep the same loudness.
        const measured = new Map<string, Promise<string[]>>();
        const evenOut = (i: number) => {
            const offsetOf = (n: number) => seq.items[n]!.audio?.offset ?? 0;
            const key = `${offsetOf(i)} ${inputs[i]}`;
            if (!measured.has(key)) {
                const heard = placed.filter((p, n) => p.input === inputs[i] && offsetOf(n) === offsetOf(i) && seq.items[n]!.audio?.normalize);
                const segments = buildTimeline(joinRanges(heard.flatMap(p => p.segments)), lengths.get(inputs[i]!)!, size.fps);
                measured.set(key, measureEvenOut(inputs[i]!, { segments, fps: size.fps, stereo: true, audioOffset: offsetOf(i) }));
            }
            return measured.get(key)!;
        };
        for (let i = 0; i < seq.items.length; i++) {
            // One frame at 60 fps can be none in a 30 fps preview; that must not stop the rest.
            const tooShort = !placed[i]!.segments.length && seq.items[i]!.keep?.some(r => r.start < lengths.get(inputs[i]!)!);
            if (tooShort && placed.some(p => p.segments.length)) continue;
            const editFile = join(tmp, `${i}.edit.json`);
            writeFileSync(editFile, JSON.stringify(itemEdit(seq, i, base, size)));
            const part = join(tmp, `${i}.mkv`);
            const r = await render(editFile, {
                preview,
                output: part,
                intermediate: true,
                placedZooms: zoomsInSequence(placed, i),
                evenOut: () => evenOut(i),
                onProgress: f => opts.onProgress?.((i + f) / (seq.items.length + 0.2)),
            });
            parts.push({ file: part, duration: r.duration });
            duration += r.duration;
        }

        const list = join(tmp, "parts.txt");
        // The exact durations matter: the parts' own are in whole milliseconds, and the error would add up join after join.
        writeFileSync(list, parts.map(p => `file '${p.file.replace(/'/g, "'\\''")}'\nduration ${p.duration.toFixed(6)}`).join("\n") + "\n");
        await runToFile([
            "-y", "-f", "concat", "-safe", "0", "-i", list,
            "-c:v", "copy", "-c:a", "aac", "-b:a", "160k",
            "-movflags", "+faststart",
        ], output, { duration, onProgress: f => opts.onProgress?.((seq.items.length + f * 0.2) / (seq.items.length + 0.2)) });

        return { output, duration, items: seq.items.length, seconds: (Date.now() - began) / 1000 };
    } finally {
        remove();
    }
}
