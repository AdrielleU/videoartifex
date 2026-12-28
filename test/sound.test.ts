import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { FFMPEG, probe } from "../src/ffmpeg.ts";
import { plan } from "../src/plan.ts";
import { evenOutFilters, keptSettings, levelFilters, render } from "../src/render.ts";
import { renderSequence } from "../src/sequence.ts";
import { validateSequence, validateSpec } from "../src/spec.ts";

const skip = spawnSync(FFMPEG, ["-version"]).status === 0 ? false : "needs ffmpeg";
const ff = (args: string[]) => {
    const r = spawnSync(FFMPEG, ["-hide_banner", "-nostdin", "-y", ...args], { maxBuffer: 64 * 1024 * 1024 });
    assert.equal(r.status, 0, r.stderr.toString().slice(-1000));
    return r;
};

/** Something like a voice: harmonics that swell and fade twice a second, about 11 dB quieter than its peak. */
const VOICE = "(sin(2*PI*140*t)+0.7*sin(2*PI*280*t)+0.5*sin(2*PI*560*t)+0.35*sin(2*PI*1120*t)+0.2*sin(2*PI*2240*t))/2.75*pow(abs(sin(2*PI*1.9*t)),0.7)";
const NOISE = "0.0015*(random(0)*2-1)"; // room noise, about -61 dB
const SOUNDS: Record<string, [string, number]> = {
    beep: ["0.5*sin(2*PI*1000*t)*between(t,4,4.2)", 10],
    tone: ["0.1*sin(2*PI*500*t)", 3],
    quiet: [`${VOICE}*0.06*(lt(t,6)+gt(t,14))+${NOISE}`, 20], // -36 dB, with a long pause
    uneven: [`${VOICE}*(0.11*lt(t,6)+0.9*between(t,10,15)+0.3*gt(t,15))+${NOISE}`, 20],
    noise: [NOISE, 5],
    rising: [`${VOICE}*(0.08+0.8*max(0,min(1,(t-3)/5)))+${NOISE}`, 14],
    loud: [`${VOICE}*0.95|${VOICE}*0.5`, 10],
};

let dir = "";
before(() => {
    dir = mkdtempSync(join(tmpdir(), "videoartifex-sound-"));
    if (skip) return;
    const picture = (d: number) => ["-f", "lavfi", "-i", `color=c=gray:s=64x36:r=30:d=${d}`];
    const x264 = ["-c:v", "libx264", "-preset", "ultrafast"];
    for (const [name, [expr, d]] of Object.entries(SOUNDS)) ff([...picture(d), "-f", "lavfi", "-i", `aevalsrc='${expr}':s=48000:d=${d}`, ...x264, "-c:a", "aac", "-b:a", "192k", join(dir, `${name}.mp4`)]);
    ff([...picture(3), ...x264, join(dir, "mute.mp4")]);
});
after(() => rmSync(dir, { recursive: true, force: true }));

let n = 0;
const rendered = async (input: string, audio: object, extra: object = {}) => {
    const file = join(dir, `${++n}.edit.json`);
    writeFileSync(file, JSON.stringify({ version: 1, input: `${input}.mp4`, output: { path: `out-${n}.mp4` }, audio, ...extra }));
    return (await render(file)).output;
};
const sequence = async (items: object[]) => {
    const file = join(dir, `s${++n}.sequence.json`);
    writeFileSync(file, JSON.stringify({ version: 1, kind: "sequence", items }));
    return (await renderSequence(file)).output;
};
const samples = (file: string) => {
    const b = ff(["-v", "error", "-i", file, "-map", "0:a:0", "-ac", "1", "-ar", "48000", "-f", "f32le", "pipe:1"]).stdout;
    return new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.length));
};
const level = (file: string | Float32Array, from: number, to: number) => {
    const s = (typeof file === "string" ? samples(file) : file).subarray(Math.round(from * 48000), Math.round(to * 48000));
    return Math.sqrt(s.reduce((a, v) => a + v * v, 0) / s.length);
};
const db = (v: number) => 20 * Math.log10(v);
/** Integrated loudness and true peak. */
const loudness = (file: string, from = 0) => {
    const e = ff(["-ss", String(from), "-i", file, "-map", "0:a:0", "-af", "ebur128=peak=true:framelog=verbose", "-f", "null", "-"]).stderr.toString();
    return { lufs: Number(/I:\s+(\S+) LUFS/.exec(e)?.[1]), peak: Number(/Peak:\s+(\S+) dBFS/.exec(e)?.[1]) };
};
/** Seconds at which each beep starts: the first sample over a tenth of the loudest. */
const beeps = (file: string) => {
    const s = samples(file);
    const loudest = s.reduce((a, v) => Math.max(a, Math.abs(v)), 0);
    const out: number[] = [];
    let last = -Infinity;
    s.forEach((v, i) => {
        if (Math.abs(v) < loudest / 10) return;
        if (i - last > 4800) out.push(i / 48000);
        last = i;
    });
    return out;
};
const near = (got: number, want: number, by: number, what = "") => assert.ok(Math.abs(got - want) <= by, `${what} ${got}, expected ${want} +-${by}`);

test("volume and normalize are checked, also in a sequence", () => {
    const ok = { version: 1, input: "a.mp4" };
    for (const audio of [{ volume: 0 }, { volume: 4, normalize: true, offset: -3 }, { normalize: false }]) assert.deepEqual(validateSpec({ ...ok, audio }).audio, audio);
    for (const volume of [-0.1, 4.01, "1", NaN]) assert.throws(() => validateSpec({ ...ok, audio: { volume } }), /audio\.volume/);
    assert.throws(() => validateSpec({ ...ok, audio: { normalize: 1 } }), /audio\.normalize/);
    assert.throws(() => validateSequence({ version: 1, kind: "sequence", items: [{ input: "a.mp4", audio: { volume: 5 } }] }), /items\[0\].*audio\.volume/);
});

test("an unchanged volume adds no filter, and silence or room noise is not raised", async () => {
    assert.deepEqual(levelFilters(), []);
    assert.deepEqual(levelFilters(0), ["volume=0"]);
    for (const lufs of [-Infinity, -70, -51]) assert.deepEqual(await evenOutFilters(async () => lufs), []);
});

test("volume changes the level by what it says, and loud sound isn't clipped", { skip }, async () => {
    const before = level(join(dir, "tone.mp4"), 0.5, 2.5);
    for (const volume of [0.5, 1, 2, 4]) near(level(await rendered("tone", { volume }), 0.5, 2.5) / before, volume, volume * 0.02, `volume ${volume}:`);
    for (const volume of [2, 4]) {
        // The encoder's very first packet may overshoot when the sound starts at full level.
        const { peak } = loudness(await rendered("loud", { volume }), 0.1);
        assert.ok(peak <= -1, `true peak ${peak} at volume ${volume}`);
    }
});

test("a muted video keeps a silent sound track; one without sound still renders", { skip }, async () => {
    const muted = await rendered("loud", { volume: 0, normalize: true });
    assert.ok(probe(muted).hasAudio);
    assert.ok(samples(muted).every(v => v === 0));
    assert.equal(probe(await rendered("mute", { volume: 2, normalize: true })).hasAudio, false);
});

test("normalize reaches the target from quiet and uneven sound, and leaves pauses quiet", { skip }, async () => {
    const out: Record<string, string> = {};
    for (const name of ["quiet", "uneven"]) {
        out[name] = await rendered(name, { normalize: true });
        const { lufs, peak } = loudness(out[name]);
        near(lufs, -14, 0.7, `${name}: LUFS`);
        assert.ok(peak <= -1, `${name}: true peak ${peak}`);
    }
    // The pause is raised with the voice, not more than it.
    const gain = (from: number, to: number) => db(level(out.quiet!, from, to) / level(join(dir, "quiet.mp4"), from, to));
    assert.ok(gain(8, 12) <= gain(1, 5) + 1, `pause +${gain(8, 12)} dB, voice +${gain(1, 5)} dB`);
    // 18 dB between the quiet and the loud part before.
    near(db(level(out.uneven!, 11, 14) / level(out.uneven!, 1, 5)), 0, 6, "uneven: dB between parts");
    // Volume comes after it.
    near(loudness(await rendered("quiet", { normalize: true, volume: 0.5 })).lufs, -20, 0.7, "LUFS at half volume");
    near(level(await rendered("noise", { normalize: true }), 1, 4) / level(join(dir, "noise.mp4"), 1, 4), 1, 0.1, "room noise alone:");
});

test("normalize and volume keep length and timing, with moved sound and cuts", { skip }, async () => {
    const keep = [{ start: 0.5, end: 3 }, { start: 3.5, end: 9 }];
    for (const offset of [0, -3, 0.25, 3]) {
        for (const extra of [{}, { keep }]) {
            const plain = await rendered("beep", { offset }, extra);
            const even = await rendered("beep", { offset, normalize: true, volume: 2 }, extra);
            const [a, b] = [beeps(plain), beeps(even)];
            assert.equal(b.length, 1, `beeps at ${b}`);
            near(b[0]!, a[0]!, 0.002, `offset ${offset}: beep at`);
            const source = 4 + offset;
            near(b[0]!, "keep" in extra ? source - (source < 3 ? 0.5 : 1) : source, 0.01, `offset ${offset}: beep at`);
            assert.equal(samples(even).length, samples(plain).length);
        }
    }
});

test("in a sequence each clip has its own volume, and the clips stay in place", { skip }, async () => {
    const plain = await sequence([{ input: "tone.mp4" }, { input: "tone.mp4", audio: { volume: 0.5 } }, { input: "tone.mp4", audio: { volume: 2 } }, { input: "mute.mp4", audio: { volume: 2 } }]);
    const first = level(plain, 0.5, 2.5);
    near(level(plain, 3.5, 5.5) / first, 0.5, 0.02);
    near(level(plain, 6.5, 8.5) / first, 2, 0.05);
    assert.ok(level(plain, 9.5, 11.5) < 1e-4);

    const items = (audio: object) => [-3, 0.25, 3].map(offset => ({ input: "beep.mp4", audio: { ...audio, offset } }));
    const [a, b] = [await sequence(items({})), await sequence(items({ normalize: true }))];
    assert.equal(samples(a).length, samples(b).length);
    const [x, y] = [beeps(a), beeps(b)];
    [1, 14.25, 27].forEach((want, i) => { near(y[i]!, want, 0.01, "beep at"); near(y[i]!, x[i]!, 0.002, "beep at"); });
    const voices = await sequence([{ input: "quiet.mp4", audio: { normalize: true } }, { input: "uneven.mp4", audio: { normalize: true } }]);
    near(loudness(voices).lufs, -14, 1, "joined voices: LUFS");
});

test("a clip split in two sounds as before the split", { skip }, async () => {
    for (const [volume, at] of [[1, 5], [1, 10], [2, 5], [0.5, 10]]) { // 5 is in the rising part, 10 in the loud one
        const audio = { normalize: true, volume, offset: 0.25 };
        const whole = await sequence([{ input: "rising.mp4", keep: [{ start: 1, end: 13 }], audio }]);
        const split = await sequence([{ input: "rising.mp4", keep: [{ start: 1, end: at }], audio }, { input: "rising.mp4", keep: [{ start: at, end: 13 }], audio }]);
        const [a, b] = [samples(whole), samples(split)];
        assert.equal(b.length, a.length);
        let worst = 0;
        for (let t = 0; t < 11.95; t += 0.1) worst = Math.max(worst, Math.abs(db(level(b, t, t + 0.1) / level(a, t, t + 0.1))));
        assert.ok(worst < 0.1, `volume ${volume}, split at ${at}: ${worst} dB apart`);
    }
});

test("the halves of a split clip keep the same evening out when one gets another volume", { skip }, async () => {
    const half = (volume: number, start: number) => ({ input: "rising.mp4", keep: [{ start, end: start + 6 }], audio: { normalize: true, volume } });
    const [same, softer] = [await sequence([half(1, 1), half(1, 7)]), await sequence([half(1, 1), half(0.5, 7)])];
    near(db(level(softer, 1, 5) / level(same, 1, 5)), 0, 0.1, "first half: dB");
    near(db(level(softer, 7, 11) / level(same, 7, 11)), -6, 0.1, "second half: dB");
});

test("a fresh plan keeps the sound, output and focus settings", () => {
    const file = join(dir, "keep.edit.json");
    const kept = { audio: { volume: 2, normalize: true }, output: { width: 1080, height: 1920, fit: "fill" }, focus: { x: 0.2, y: 0.5 } };
    writeFileSync(file, JSON.stringify({ version: 1, input: "a.mp4", keep: [{ start: 1, end: 2 }], zooms: [], ...kept }));
    assert.deepEqual(keptSettings(file), kept);
    assert.deepEqual(keptSettings(join(dir, "none.edit.json")), {});
    const analysis = { version: 1 as const, input: "a.mp4", media: { duration: 9, width: 64, height: 36, fps: 30, hasAudio: true }, silences: [], activity: [] };
    assert.deepEqual(plan(analysis, { kept: keptSettings(file) }), { version: 1, input: "a.mp4", ...kept });
});
