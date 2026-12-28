import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { FFMPEG, probe } from "../src/ffmpeg.ts";
import { render } from "../src/render.ts";
import { renderSequence } from "../src/sequence.ts";
import { startUi } from "../src/ui/server.ts";

const skip = spawnSync(FFMPEG, ["-version"]).status === 0 ? false : "needs ffmpeg";
const ff = (args: string[]) => {
    const r = spawnSync(FFMPEG, ["-hide_banner", "-nostdin", "-v", "error", "-y", ...args], { maxBuffer: 64 * 1024 * 1024 });
    assert.equal(r.status, 0, r.stderr.toString());
    return r.stdout;
};

let dir = "";
before(() => {
    dir = mkdtempSync(join(tmpdir(), "videoartifex-render-"));
    // 10 s, silent except for a beep from 4.0 to 4.2 s.
    if (!skip) ff(["-f", "lavfi", "-i", "color=c=gray:s=64x36:r=30:d=10", "-f", "lavfi", "-i", "aevalsrc='0.5*sin(2*PI*1000*t)*between(t,4,4.2)':s=48000:d=10", "-c:v", "libx264", "-preset", "ultrafast", "-c:a", "aac", join(dir, "a.mp4")]);
});
after(() => rmSync(dir, { recursive: true, force: true }));

/** Seconds at which each beep starts. */
function beeps(file: string): number[] {
    const pcm = ff(["-i", file, "-map", "0:a:0", "-ac", "1", "-ar", "8000", "-f", "s16le", "pipe:1"]);
    const out: number[] = [];
    let last = -Infinity;
    for (let i = 0; i + 1 < pcm.length; i += 2) {
        if (Math.abs(pcm.readInt16LE(i)) < 4000) continue;
        const t = i / 2 / 8000;
        if (t - last > 0.1) out.push(t);
        last = t;
    }
    return out;
}
const near = (got: number[], want: number[]) => {
    assert.equal(got.length, want.length, `beeps at ${got}, expected ${want}`);
    want.forEach((w, i) => assert.ok(Math.abs(got[i]! - w) < 0.03, `beep at ${got[i]}, expected ${w}`));
};
const edit = (name: string, extra: object) => {
    const file = join(dir, `${name}.edit.json`);
    writeFileSync(file, JSON.stringify({ version: 1, input: "a.mp4", output: { path: `${name}.mp4` }, ...extra }));
    return file;
};

test("moved sound lands where it should, both ways, with and without cuts", { skip }, async () => {
    for (const offset of [0, 3, -3, 0.25]) {
        const r = await render(edit("shift", { audio: { offset } }));
        near(beeps(r.output), [4 + offset]);
        // Cutting the first 0.5 s and the last second moves picture and sound alike.
        const cut = await render(edit("cut", { keep: [{ start: 0.5, end: 9 }], audio: { offset } }));
        near(beeps(cut.output), [3.5 + offset]);
        assert.ok(Math.abs(probe(cut.output).duration - 8.5) < 0.1);
    }
});

test("the sound can be moved as far as the video is long, so a clip can use any part of it", { skip }, async () => {
    ff(["-f", "lavfi", "-i", "color=c=gray:s=64x36:r=30:d=60", "-f", "lavfi", "-i", "aevalsrc='0.5*sin(2*PI*1000*t)*between(t,50,50.2)':s=48000:d=60", "-c:v", "libx264", "-preset", "ultrafast", "-c:a", "aac", join(dir, "long.mp4")]);
    const far = (offset: number, extra = {}) => render(edit("far", { input: "long.mp4", audio: { offset }, ...extra }));
    near(beeps((await far(-45)).output), [5]);
    near(beeps((await far(-45, { keep: [{ start: 3, end: 8 }] })).output), [2]);
    near(beeps((await far(59)).output), []);
    for (const offset of [60, -61]) await assert.rejects(far(offset), /past the end of the video/);

    // Split in two, with the far end of the sound under the first part.
    const file = join(dir, "far.sequence.json");
    writeFileSync(file, JSON.stringify({ version: 1, kind: "sequence", items: [{ input: "long.mp4", keep: [{ start: 0, end: 4 }], audio: { offset: -48 } }, { input: "long.mp4", keep: [{ start: 48, end: 52 }] }] }));
    near(beeps((await renderSequence(file)).output), [2, 6]);
});

test("in a sequence each clip moves its own sound, and the next clip stays in place", { skip }, async () => {
    const file = join(dir, "both.sequence.json");
    writeFileSync(file, JSON.stringify({ version: 1, kind: "sequence", items: [{ input: "a.mp4", audio: { offset: -2 } }, { input: "a.mp4" }, { input: "a.mp4", audio: { offset: 1 } }] }));
    near(beeps((await renderSequence(file)).output), [2, 14, 25]);
});

test("a failed render leaves the earlier one alone, and no half-written file", { skip }, async () => {
    const file = edit("safe", {});
    const { output } = await render(file);
    const good = readFileSync(output);
    writeFileSync(file, JSON.stringify({ version: 1, input: "a.mp4", output: { path: "safe.mp4", width: 100000, height: 100000 } }));
    await assert.rejects(render(file));
    assert.ok(readFileSync(output).equals(good));
    assert.deepEqual(readdirSync(dir).filter(n => n.startsWith(".")), []);
});

test("ui: the waveform shows the beep, and a fresh plan keeps the sound where it was put", { skip }, async () => {
    const ui = await startUi({ dir, port: 0 });
    try {
        const { rate, peaks } = await (await fetch(`${ui.url}/api/peaks?v=a.mp4`)).json() as { rate: number; peaks: string };
        const wave = Buffer.from(peaks, "base64");
        assert.ok(Math.abs(wave.length / rate - 10) < 0.1);
        assert.ok(Math.abs(wave.findIndex(p => p > 60) / rate - 4) < 0.05);

        writeFileSync(join(dir, "a.edit.json"), JSON.stringify({ version: 1, input: "a.mp4", audio: { offset: 1.5 } }));
        await fetch(`${ui.url}/api/run?v=a.mp4&action=analyze`, { method: "POST", body: JSON.stringify({ captions: false }) });
        const idle = async () => {
            for (;;) {
                const { job } = await (await fetch(`${ui.url}/api/videos`)).json() as { job: { done: boolean; error?: string } };
                if (job.done) return assert.equal(job.error, undefined);
                await new Promise(r => setTimeout(r, 50));
            }
        };
        await idle();
        await fetch(`${ui.url}/api/run?v=a.mp4&action=plan`, { method: "POST", body: "{}" });
        await idle();
        const planned = JSON.parse(readFileSync(join(dir, "a.edit.json"), "utf8"));
        assert.deepEqual(planned.audio, { offset: 1.5 });
        assert.ok(planned.keep.some((k: { start: number; end: number }) => k.start <= 5.5 && k.end >= 5.7), JSON.stringify(planned.keep));
    } finally {
        ui.close();
    }
});
