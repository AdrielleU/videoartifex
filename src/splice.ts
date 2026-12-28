import type { AudioSpec, Range, Zoom } from "./spec.ts";
import { buildTimeline, rangeToOutput, type Segment } from "./timeline.ts";
import { DEFAULT_EASE, type OutputZoom } from "./zoom.ts";

/** What a clip takes along when it moves between an edit file and a sequence. */
const CARRIED = ["keep", "zooms", "audio", "focus"] as const;

export interface ClipItem {
    input: string;
    title?: string;
    keep?: Range[];
    zooms?: Zoom[];
    audio?: AudioSpec;
}

/** A sequence item for a video, with the cuts, zooms and sound settings of its own edit, if it has one. */
export function itemFromEdit(input: string, title: string, edit: object | null | undefined): ClipItem {
    const from = (edit ?? {}) as Record<string, unknown>;
    const item: Record<string, unknown> = { input, title };
    for (const k of CARRIED) if (from[k] !== undefined) item[k] = structuredClone(from[k]);
    return item as unknown as ClipItem;
}

/**
 * Splits a clip at source time `t` into two that together play exactly like
 * it did. The split lands on a frame of the finished video, so no frame is
 * lost or doubled. A side on which nothing plays (the start, the end, or a cut
 * there) is null, and the other side is the clip unchanged.
 *
 * A zoom that runs across the split goes to both halves, whole: `zoomsInSequence`
 * keeps it one smooth zoom for as long as the halves follow each other.
 */
export function splitItem<T extends ClipItem>(item: T, t: number, duration: number, fps: number): { left: T | null; right: T | null } {
    // The frame on screen at `t` becomes the first of the right half. The slack is for times rounded to 3 decimals.
    const at = Math.round((Math.floor(t * fps + 0.05) / fps) * 1000) / 1000;
    // Rounded up, because the renderer stops at the real end anyway and rounding down could lose a frame.
    const keep = item.keep ?? [{ start: 0, end: Math.ceil(duration * 1000) / 1000 }];
    const half = (from: number, to: number): T | null => {
        const kept = keep.map(r => ({ start: Math.max(r.start, from), end: Math.min(r.end, to) })).filter(r => r.end > r.start);
        if (!buildTimeline(kept, duration, fps).length) return null;
        const out = structuredClone(item);
        out.keep = kept;
        const zooms = out.zooms?.filter(z => z.start < to && z.end > from);
        if (zooms?.length) out.zooms = zooms; else delete out.zooms;
        return out;
    };
    const left = half(0, at);
    const right = half(at, Infinity);
    return left && right ? { left, right } : { left: left && item, right: right && item };
}

export interface PlacedClip {
    input: string;
    zooms?: Zoom[];
    segments: Segment[];
}

const sameZoom = (a: Zoom, b: Zoom) => a.start === b.start && a.end === b.end && a.x === b.x && a.y === b.y && a.scale === b.scale && a.ease === b.ease;

/**
 * The zooms of one clip on its own output timeline. Where the clip next to it
 * is the other half of a split and has the same zoom, that zoom starts before
 * 0 or ends after the clip, so it doesn't zoom out and in again at the split.
 */
export function zoomsInSequence(clips: PlacedClip[], index: number): OutputZoom[] {
    const clip = clips[index]!;
    /** Seconds the zoom goes on for in the clips before (-1) or after (1) this one. */
    const beyond = (zoom: Zoom, dir: 1 | -1): number => {
        let sum = 0;
        for (let i = index; ; i += dir) {
            const a = clips[i]!, b = clips[i + dir];
            if (!b || b.input !== clip.input || !b.zooms?.some(z => sameZoom(z, zoom))) return sum;
            const [first, second] = dir > 0 ? [a, b] : [b, a];
            const gapStart = first.segments.at(-1)?.end, gapEnd = second.segments[0]?.start;
            if (gapStart === undefined || gapEnd === undefined || gapEnd < gapStart - 1e-6) return sum;
            if (zoom.end <= gapEnd || zoom.start >= gapStart) return sum;
            sum += rangeToOutput(b.segments, zoom).reduce((n, r) => n + r.end - r.start, 0);
        }
    };
    return (clip.zooms ?? [])
        .flatMap(zoom => rangeToOutput(clip.segments, zoom).map(r => ({
            start: r.start - beyond(zoom, -1), end: r.end + beyond(zoom, 1),
            x: zoom.x, y: zoom.y, scale: zoom.scale, ease: zoom.ease ?? DEFAULT_EASE,
        })))
        .filter(z => z.end - z.start >= 0.2)
        .sort((a, b) => a.start - b.start);
}
