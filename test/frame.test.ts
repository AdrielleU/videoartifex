import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { FFMPEG, probe } from "../src/ffmpeg.ts";
import { render } from "../src/render.ts";
import { renderSequence } from "../src/sequence.ts";
import { validateSequence, validateSpec } from "../src/spec.ts";
import { fillView, zoomAt } from "../src/zoom.ts";

const skip = spawnSync(FFMPEG, ["-version"]).status === 0 ? false : "needs ffmpeg";
const ff = (args: string[]) => {
    const r = spawnSync(FFMPEG, ["-hide_banner", "-nostdin", "-v", "error", "-y", ...args], { maxBuffer: 256 * 1024 * 1024 });
    assert.equal(r.status, 0, r.stderr.toString());
    return r.stdout;
};

const SIZES = { wide: [640, 360], tall: [360, 640], odd: [641, 361] } as const;
type Clip = keyof typeof SIZES;

let dir = "";
before(() => {
    dir = mkdtempSync(join(tmpdir(), "videoartifex-frame-"));
    if (skip) return;
    // Full colour in every pixel (yuv444p), or the last column of an odd size would be off by itself.
    // Every pixel says where it comes from: red grows from left to right, green from top to bottom. Blue is never low, so black stands out.
    for (const [name, [w, h]] of Object.entries(SIZES)) {
        ff(["-f", "lavfi", "-i", `color=c=black:s=${w}x${h}:r=30:d=0.04,format=gbrp,geq=r='255*X/(W-1)':g='255*Y/(H-1)':b=160,loop=59:1,format=yuv444p`, "-c:v", "ffv1", join(dir, `${name}.mkv`)]);
    }
});
after(() => rmSync(dir, { recursive: true, force: true }));

interface Pic { w: number; h: number; rgb: Buffer }
function frame(file: string, t: number): Pic {
    const { width: w, height: h } = probe(file);
    const rgb = ff(["-i", file, "-vf", `select='eq(n,${Math.round(t * 30)})'`, "-frames:v", "1", "-pix_fmt", "rgb24", "-f", "rawvideo", "pipe:1"]);
    assert.equal(rgb.length, w * h * 3);
    return { w, h, rgb };
}
/** The place in the source (0..1) shown at a place in the output (0..1). */
function shown(p: Pic, x: number, y: number): [number, number] {
    const i = (Math.round(y * (p.h - 1)) * p.w + Math.round(x * (p.w - 1))) * 3;
    return [p.rgb[i]! / 255, p.rgb[i + 1]! / 255];
}
function noBlack(p: Pic, what: string) {
    let low = 255;
    for (let i = 2; i < p.rgb.length; i += 3) low = Math.min(low, p.rgb[i]!);
    assert.ok(low > 130, `${what}: black shows (blue goes down to ${low})`);
}
/** Checks corners and centre against the part of the source that should be visible. */
function shows(p: Pic, v: { left: number; top: number; width: number; height: number }, what: string) {
    noBlack(p, what);
    for (const [x, y] of [[0, 0], [1, 0], [0, 1], [1, 1], [0.5, 0.5]] as const) {
        const [gx, gy] = shown(p, x, y);
        const wx = v.left + v.width * x, wy = v.top + v.height * y;
        assert.ok(Math.abs(gx - wx) < 0.02 && Math.abs(gy - wy) < 0.02, `${what}: at ${x},${y} it shows ${gx.toFixed(3)},${gy.toFixed(3)}, expected ${wx.toFixed(3)},${wy.toFixed(3)}`);
    }
}
const clamp = (v: number, hi: number) => Math.min(Math.max(v, 0), hi);
/** What should be in view, worked out without the renderer's code: a window of the output's shape around a point. */
function windowAt(clip: Clip, [ow, oh]: readonly [number, number], x: number, y: number, scale = 1) {
    const [w, h] = SIZES[clip];
    const width = Math.min(1, (ow / oh) / (w / h)) / scale, height = Math.min(1, (w / h) / (ow / oh)) / scale;
    return { left: clamp(x - width / 2, 1 - width), top: clamp(y - height / 2, 1 - height), width, height };
}
let n = 0;
async function rendered(clip: Clip, extra: Record<string, unknown>, preview = false): Promise<string> {
    const file = join(dir, `${n++}.edit.json`);
    writeFileSync(file, JSON.stringify({ version: 1, input: `${clip}.mkv`, ...extra }));
    return (await render(file, { preview, output: join(dir, `${n}.mp4`) })).output;
}

const SHAPES: [Clip, readonly [number, number]][] = [["wide", [360, 640]], ["wide", [360, 360]], ["tall", [640, 360]], ["odd", [270, 480]], ["wide", [271, 481]], ["odd", [333, 335]]];

test("fill covers the frame around the focus, with and without a zoom", { skip }, async () => {
    for (const [clip, size] of SHAPES) {
        // Odd sizes can only go wrong by a pixel, and the far edge is where that would show.
        for (const f of [...size, ...SIZES[clip]].some(v => v % 2) ? [1] : [0, 0.5, 1]) {
            const what = `${clip} to ${size.join("x")}, focus ${f}`;
            // The zoom aims at the far side, which the crop leaves out.
            const zoom = { start: 0.5, end: 1.5, x: f === 1 ? 0.1 : 0.9, y: f === 1 ? 0.2 : 0.8, scale: 2, ease: 0.3 };
            const file = await rendered(clip, { output: { width: size[0], height: size[1], fit: "fill", crf: 5 }, focus: { x: f, y: f }, zooms: [zoom] });
            const { width, height } = probe(file);
            assert.deepEqual([width, height], size.map(v => Math.round(v / 2) * 2));
            shows(frame(file, 0.2), windowAt(clip, size, f, f), what);
            shows(frame(file, 1), windowAt(clip, size, zoom.x, zoom.y, 2), `${what}, zoomed`);
            // On the way there the picture is where the page's live preview draws it.
            const view = fillView({ width: SIZES[clip][0], height: SIZES[clip][1] }, { width, height }, { x: f, y: f });
            const z = zoomAt([zoom], 0.6, view);
            assert.ok(z.scale > 1.1 && z.scale < 1.9);
            shows(frame(file, 0.6), { left: z.left + view.left / z.scale, top: z.top + view.top / z.scale, width: view.width / z.scale, height: view.height / z.scale }, `${what}, zooming in`);
        }
    }
});

test("without fill the whole picture shows between black bars, whatever the focus", { skip }, async () => {
    const size = { width: 360, height: 640 };
    const plain = await rendered("wide", { output: size });
    const same = await rendered("wide", { output: { ...size, fit: "fit" }, focus: { x: 0, y: 1 } });
    const p = frame(plain, 0.5);
    assert.ok(frame(same, 0.5).rgb.equals(p.rgb));
    assert.deepEqual([...p.rgb.subarray(0, 3)], [0, 0, 0]);
    assert.ok(shown(p, 0, 0.5)[0] < 0.02 && shown(p, 1, 0.5)[0] > 0.98);
});

test("clips of different shapes all fill, each around its own focus, and the preview shows the same", { skip }, async () => {
    const items = [
        { input: "wide.mkv", focus: { x: 0.2, y: 0.5 }, keep: [{ start: 0, end: 1 }] },
        { input: "tall.mkv", focus: { x: 0.5, y: 0.9 }, keep: [{ start: 0, end: 1 }] },
        { input: "wide.mkv", keep: [{ start: 0, end: 1 }], zooms: [{ start: 0, end: 1, x: 0.1, y: 0.5, scale: 2, ease: 0.2 }] },
    ];
    const file = join(dir, "mix.sequence.json");
    writeFileSync(file, JSON.stringify({ version: 1, kind: "sequence", output: { width: 720, height: 720, fit: "fill" }, items }));
    for (const preview of [false, true]) {
        const { output } = await renderSequence(file, { preview });
        assert.equal(probe(output).width, preview ? 540 : 720);
        const want = [windowAt("wide", [720, 720], 0.2, 0.5), windowAt("tall", [720, 720], 0.5, 0.9), windowAt("wide", [720, 720], 0.1, 0.5, 2)];
        want.forEach((v, i) => shows(frame(output, i + 0.5), v, `clip ${i + 1}${preview ? ", preview" : ""}`));
    }
});

test("captions keep their place in the frame when the picture is cropped", { skip }, async () => {
    writeFileSync(join(dir, "words.json"), JSON.stringify({ words: [{ start: 0, end: 1.9, text: "MMMMMMMM" }] }));
    const file = await rendered("wide", { output: { width: 360, height: 640, fit: "fill" }, focus: { x: 1 }, captions: { transcript: "words.json", highlight: "#FFFFFF" } });
    const p = frame(file, 1);
    let left = p.w, right = 0;
    for (let i = 0; i < p.rgb.length; i += 3) {
        if (Math.min(p.rgb[i]!, p.rgb[i + 1]!, p.rgb[i + 2]!) < 235) continue;
        left = Math.min(left, (i / 3) % p.w); right = Math.max(right, (i / 3) % p.w);
    }
    assert.ok(right - left > 100 && Math.abs((left + right) / 2 - 180) < 6, `the text runs from ${left} to ${right} of 360`);
});

test("fit and focus are checked", () => {
    const ok = { version: 1, input: "a.mp4", output: { fit: "fill" }, focus: { x: 0, y: 1 } };
    validateSpec(ok);
    validateSpec({ ...ok, focus: { x: 0.3 } });
    assert.throws(() => validateSpec({ ...ok, output: { fit: "stretch" } }), /output\.fit/);
    assert.throws(() => validateSpec({ ...ok, focus: { x: 1.2, y: 0 } }), /focus\.x/);
    assert.throws(() => validateSpec({ ...ok, focus: 0.5 }), /"focus"/);
    assert.throws(() => validateSequence({ version: 1, kind: "sequence", items: [{ input: "a.mp4", focus: { y: "top" } }] }), /items\[0\]: focus\.y/);
});
