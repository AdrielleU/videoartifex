import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { FFMPEG, probe } from "../src/ffmpeg.ts";
import { combine, renderSequence } from "../src/sequence.ts";
import { validateSequence, type SequenceItem, type SequenceSpec } from "../src/spec.ts";
import { itemFromEdit, splitItem, zoomsInSequence, type ClipItem } from "../src/splice.ts";
import { buildTimeline, outputDuration } from "../src/timeline.ts";
import { startUi } from "../src/ui/server.ts";
import { zoomAt, zoomsToOutput } from "../src/zoom.ts";

const skip = spawnSync(FFMPEG, ["-version"]).status === 0 ? false : "needs ffmpeg";
const ff = (args: string[]) => {
    const r = spawnSync(FFMPEG, ["-hide_banner", "-nostdin", "-v", "error", "-y", ...args], { maxBuffer: 64 * 1024 * 1024 });
    assert.equal(r.status, 0, r.stderr.toString());
    return r.stdout;
};

let dir = "";
/** A gray clip that turns white exactly while it beeps, for 0.2 s from `at`. */
function clip(name: string, { size = "64x36", fps = 30, length = 5, at = 2, sound = length }: { size?: string; fps?: number; length?: number; at?: number; sound?: number }) {
    ff(["-f", "lavfi", "-i", `color=c=0x303030:s=${size}:r=${fps}:d=${length},drawbox=color=white:t=fill:enable='between(t,${at}-0.001,${at}+0.199)'`,
        ...(sound ? ["-f", "lavfi", "-i", `aevalsrc='0.5*sin(2*PI*1000*t)*between(t,${at},${at}+0.2)':s=48000:d=${sound}`] : []),
        "-c:v", "libx264", "-preset", "ultrafast", ...(sound ? ["-c:a", "aac"] : []), join(dir, name)]);
}
const ODD = "Ana's \"best\" vidéo %20 #1.mp4";
before(() => {
    dir = mkdtempSync(join(tmpdir(), "videoartifex-splice-"));
    if (skip) return;
    clip("a.mp4", {});
    clip("tall 25.mp4", { size: "36x64", fps: 25, length: 3, at: 1, sound: 0 });
    clip("short sound.mp4", { size: "48x48", fps: 24, length: 4, at: 1, sound: 2 });
    clip(ODD, { fps: 60, length: 2, at: 0.5 });
});
after(() => rmSync(dir, { recursive: true, force: true }));

/** Beeps and flashes by position in the file: every sample and frame counts, whatever its timestamp says. */
function measure(file: string) {
    const starts = (n: number, on: (i: number) => boolean, rate: number) => {
        const out: number[] = [];
        let last = -Infinity;
        for (let i = 0; i < n; i++) {
            if (!on(i)) continue;
            if ((i - last) / rate > 0.1) out.push(i / rate);
            last = i;
        }
        return out;
    };
    const pcm = ff(["-i", file, "-map", "0:a:0", "-ac", "1", "-ar", "8000", "-f", "s16le", "pipe:1"]);
    const luma = ff(["-i", file, "-map", "0:v:0", "-fps_mode", "passthrough", "-vf", "crop=iw/8:ih/8,scale=1:1,format=gray", "-f", "rawvideo", "pipe:1"]);
    return {
        duration: probe(file).duration,
        frames: luma.length,
        beeps: starts(pcm.length >> 1, i => Math.abs(pcm.readInt16LE(i * 2)) > 4000, 8000),
        flashes: starts(luma.length, i => luma[i]! > 200, 30),
    };
}
const near = (got: number[], want: number[], what: string) => {
    assert.equal(got.length, want.length, `${what} at ${got}, expected ${want}`);
    want.forEach((w, i) => assert.ok(Math.abs(got[i]! - w) < 0.03, `${what} at ${got[i]}, expected ${w}`));
};
async function rendered(items: SequenceItem[], extra: Partial<SequenceSpec> = {}, preview = false) {
    const file = join(dir, "out.sequence.json");
    writeFileSync(file, JSON.stringify(validateSequence({ version: 1, kind: "sequence", items, ...extra })));
    return measure((await renderSequence(file, { preview })).output);
}
const zoom = { start: 1, end: 4, x: 0.8, y: 0.3, scale: 2, ease: 0.5 };

test("a split loses and doubles no frame, wherever it falls", () => {
    for (const fps of [24, 25, 30, 50, 60]) {
        for (const keep of [undefined, [{ start: 0.512, end: 1.9 }, { start: 2.2, end: 4.017 }]]) {
            const frames = (i: ClipItem | null) => (i ? Math.round(outputDuration(buildTimeline(i.keep, 5.0168, fps)) * fps) : 0);
            const item = { input: "a.mp4", ...(keep ? { keep } : {}) };
            for (let t = 0; t <= 5.02; t += 0.0071) {
                const { left, right } = splitItem(item, t, 5.0168, fps);
                assert.equal(frames(left) + frames(right), frames(item), `${fps} fps at ${t}`);
                assert.ok(left || right);
            }
        }
    }
});

test("split at the start, the end or inside a cut", () => {
    const item = { input: "a.mp4", title: "Intro", audio: { offset: 1 }, focus: { x: 0.2, y: 0.5 }, keep: [{ start: 1, end: 2 }, { start: 3, end: 4 }] };
    for (const t of [0, 0.5, 1]) assert.deepEqual(splitItem(item, t, 5, 30), { left: null, right: item });
    for (const t of [4, 4.5, 5, 99]) assert.deepEqual(splitItem(item, t, 5, 30), { left: item, right: null });
    const { left, right } = splitItem(item, 2.5, 5, 30);
    assert.deepEqual(left, { ...item, keep: [{ start: 1, end: 2 }] });
    assert.deepEqual(right, { ...item, keep: [{ start: 3, end: 4 }] });
});

test("a zoom across a split stays one zoom, until something comes between", () => {
    const item = { input: "a.mp4", zooms: [{ start: 0, end: 0.8, x: 0.5, y: 0.5, scale: 1.5 }, zoom] };
    const place = (i: ClipItem) => ({ input: i.input, zooms: i.zooms, segments: buildTimeline(i.keep, 5, 30) });
    const whole = zoomsToOutput(item.zooms, buildTimeline(undefined, 5, 30));
    const one = splitItem(item, 2, 5, 30), two = splitItem(one.right!, 2.1, 5, 30);
    const parts = [one.left!, two.left!, two.right!];
    validateSequence({ version: 1, kind: "sequence", items: parts });
    assert.equal(parts[0]!.zooms!.length, 2);
    assert.equal(parts[1]!.zooms!.length, 1);
    const clips = parts.map(place);
    let from = 0;
    clips.forEach((c, i) => {
        const length = outputDuration(c.segments);
        const mine = zoomsInSequence(clips, i);
        for (let f = 0; f < Math.round(length * 30); f++) {
            const got = zoomAt(mine, f / 30), want = zoomAt(whole, from + f / 30);
            assert.ok(Math.abs(got.scale - want.scale) < 1e-6 && Math.abs(got.left - want.left) < 1e-6, `part ${i}, frame ${f}: ${got.scale}, expected ${want.scale}`);
        }
        from += length;
    });
    // With another clip in between, or in the other order, each half zooms on its own again.
    const other = place({ input: "b.mp4" });
    assert.deepEqual(zoomsInSequence([clips[0]!, other, clips[2]!], 0).at(-1)!.end, 2);
    assert.deepEqual(zoomsInSequence([clips[2]!, clips[0]!], 1), zoomsToOutput(parts[0]!.zooms!, clips[0]!.segments));
});

test("rendered: split changes nothing, and an insert lands on the second", { skip }, async () => {
    const item: SequenceItem = { input: "a.mp4", audio: { offset: 0.5 }, zooms: [zoom] };
    const whole = await rendered([item]);
    near(whole.beeps, [2.5], "beep");
    near(whole.flashes, [2], "flash");
    const { left, right } = splitItem(item, 2.1, 5, 30);
    const split = await rendered([left!, right!]);
    assert.equal(split.frames, whole.frames);
    assert.ok(Math.abs(split.duration - whole.duration) < 0.002, `${split.duration}, was ${whole.duration}`);
    near(split.beeps, whole.beeps, "beep");
    near(split.flashes, whole.flashes, "flash");
    // 2.1 s of the clip, then 2 s of the other (flash and beep at 0.5 s in it), then the rest. The split falls inside the flash.
    const inserted = await rendered([left!, { input: ODD }, right!]);
    near([inserted.duration], [7], "end");
    near(inserted.flashes, [2, 2.6, 4.1], "flash");
    near(inserted.beeps, [2.6, 4.5], "beep");
});

test("rendered: the picture of a zoom doesn't move when the clip is split in it", { skip }, async () => {
    ff(["-f", "lavfi", "-i", "testsrc2=s=128x72:r=30:d=5", "-c:v", "libx264", "-preset", "ultrafast", join(dir, "pattern.mp4")]);
    const item: SequenceItem = { input: "pattern.mp4", zooms: [zoom] };
    const frames = async (items: SequenceItem[]) => {
        await rendered(items, { output: { crf: 10 } });
        return ff(["-i", join(dir, "out.edited.mp4"), "-pix_fmt", "gray", "-f", "rawvideo", "pipe:1"]);
    };
    /** The worst frame's mean difference in brightness, 0..255. */
    const worst = (a: Buffer, b: Buffer) => {
        assert.equal(a.length, b.length);
        const size = 128 * 72;
        let max = 0;
        for (let f = 0; f < a.length / size; f++) {
            let sum = 0;
            for (let i = f * size; i < (f + 1) * size; i++) sum += Math.abs(a[i]! - b[i]!);
            max = Math.max(max, sum / size);
        }
        return max;
    };
    const whole = await frames([item]);
    for (const t of [1.2, 2.5]) {
        const { left, right } = splitItem(item, t, 5, 30);
        assert.ok(worst(whole, await frames([left!, right!])) < 3);
        // The same split with zooms that end and start at it does show, so the check above means something.
        const broken = [{ ...left!, zooms: [{ ...zoom, end: t }] }, { ...right!, zooms: [{ ...zoom, start: t }] }];
        assert.ok(worst(whole, await frames(broken)) > 6);
    }
});

test("rendered: other sizes, frame rates and missing or short sound stay in sync, also over many joins", { skip }, async () => {
    const mixed = await rendered([{ input: "a.mp4" }, { input: "tall 25.mp4" }, { input: "short sound.mp4" }, { input: ODD }, { input: "a.mp4" }]);
    near(mixed.flashes, [2, 6, 9, 12.5, 16], "flash");
    near(mixed.beeps, [2, 9, 12.5, 16], "beep");
    // 7-frame pieces are not whole milliseconds, so rounding would add up.
    const pieces: SequenceItem[] = [];
    let rest: ClipItem | null = { input: "a.mp4" };
    for (let f = 7; rest; f += 7) {
        const s: { left: ClipItem | null; right: ClipItem | null } = splitItem(rest, f / 30, 5, 30);
        pieces.push(s.left!);
        rest = s.right;
    }
    const many = await rendered([...pieces, { input: "a.mp4" }]);
    assert.equal(pieces.length, 22);
    near([many.duration], [10], "end");
    assert.ok(Math.abs(many.duration - 10) < 0.002, `${many.duration}`);
    near(many.beeps, [2, 7], "beep");
    near(many.flashes, [2, 7], "flash");
});

test("a clip of one frame renders, and doesn't stop a preview at half the frame rate", { skip }, async () => {
    const one = await rendered([{ input: "a.mp4", keep: [{ start: 2.467, end: 2.5 }] }, { input: "a.mp4" }]);
    assert.equal(one.frames, 151);
    const items = [{ input: ODD, keep: [{ start: 0.017, end: 0.033 }] }, { input: ODD }];
    assert.equal((await rendered(items)).frames, 121);
    assert.ok([60, 61].includes((await rendered(items, {}, true)).frames));
});

test("combine: own edits come along, except their file name; unusable ones are named", { skip }, () => {
    const keep = [{ start: 1, end: 4 }];
    writeFileSync(join(dir, "a.edit.json"), JSON.stringify({ version: 1, input: "a.mp4", keep, zooms: [zoom], audio: { offset: 1 }, focus: { x: 0.1, y: 0.5 }, captions: { transcript: "a.transcript.json", position: "top" }, output: { path: "final.mp4", width: 640, height: 360 } }));
    writeFileSync(join(dir, "tall 25.edit.json"), JSON.stringify({ version: 1, input: "a.mp4", keep }));
    writeFileSync(join(dir, "short sound.edit.json"), "{");
    const { sequence, ignored } = combine(dir, ["a.mp4", "tall 25.mp4", "short sound.mp4", "a.mp4"]);
    const a = { ...itemFromEdit("a.mp4", "a", null), keep, zooms: [zoom], audio: { offset: 1 }, focus: { x: 0.1, y: 0.5 } };
    assert.deepEqual(sequence.items, [a, { input: "tall 25.mp4", title: "tall 25" }, { input: "short sound.mp4", title: "short sound" }, a]);
    assert.deepEqual(sequence.captions, { position: "top" });
    assert.deepEqual(sequence.output, { width: 640, height: 360 });
    assert.match(ignored.join(), /^short sound\.edit\.json: /);
});

test("ui: combining makes a new file at once and never replaces one", { skip }, async () => {
    const ui = await startUi({ dir, port: 0 });
    const post = async (body: object) => {
        const r = await fetch(`${ui.url}/api/combine`, { method: "POST", body: JSON.stringify(body) });
        return { status: r.status, ...await r.json() as { name: string; error?: string } };
    };
    try {
        writeFileSync(join(dir, "a-combined.edited.mp4"), "a render");
        assert.equal((await post({ videos: ["a.mp4"] })).name, "a-combined-2.sequence.json");
        assert.equal((await post({ videos: ["a.mp4", ODD] })).name, "combined.sequence.json");
        const first = readFileSync(join(dir, "combined.sequence.json"), "utf8");
        assert.equal((await post({ videos: [ODD, "a.mp4"], name: "combined.sequence.json" })).name, "combined-2.sequence.json");
        assert.equal(readFileSync(join(dir, "combined.sequence.json"), "utf8"), first);
        // Not the name of a video either: its render would write over that video's render.
        assert.equal((await post({ videos: ["a.mp4", ODD], name: "a" })).name, "a-2.sequence.json");
        assert.equal((await post({ videos: ["a.mp4", ODD], name: "/Été \"1\"" })).name, "Été \"1\".sequence.json");
        const seq = await (await fetch(`${ui.url}/api/sequence?s=combined.sequence.json`)).json() as { items: { error: string | null }[] };
        assert.deepEqual(seq.items.map(i => i.error), [null, null]);
        assert.equal((await post({ videos: ["a.mp4", ODD], name: "../up" })).status, 400);
        for (const videos of [[], ["../a.mp4"], ["a.edit.json"], [1]]) assert.equal((await post({ videos })).status, 400);
        assert.equal((await post({ videos: ["gone.mp4"] })).status, 404);
        assert.ok(!existsSync(join(dir, "a.analysis.json")));
    } finally {
        ui.close();
    }
});
