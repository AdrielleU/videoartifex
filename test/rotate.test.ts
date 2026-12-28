import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { FFMPEG, probe } from "../src/ffmpeg.ts";
import { render } from "../src/render.ts";

const skip = spawnSync(FFMPEG, ["-version"]).status === 0 ? false : "needs ffmpeg";
const ff = (args: string[]) => {
    const r = spawnSync(FFMPEG, ["-hide_banner", "-nostdin", "-v", "error", "-y", ...args], { maxBuffer: 64 * 1024 * 1024 });
    assert.equal(r.status, 0, r.stderr.toString());
    return r.stdout;
};

test("an upright phone video, stored lying down with a turn tag, exports upright", { skip }, async () => {
    const dir = mkdtempSync(join(tmpdir(), "videoartifex-rotate-"));
    try {
        // Stored 320x180: red on the left, blue on the right.
        ff(["-f", "lavfi", "-i", "color=red:s=160x180:d=1", "-f", "lavfi", "-i", "color=blue:s=160x180:d=1", "-filter_complex", "hstack", "-c:v", "libx264", "-pix_fmt", "yuv420p", join(dir, "flat.mp4")]);
        const size = (f: string) => { const m = probe(f); return [m.width, m.height]; };
        for (const [turn, want] of [["90", [180, 320]], ["-90", [180, 320]], ["180", [320, 180]]] as const) {
            const name = `turned${turn}`;
            ff(["-display_rotation", turn, "-i", join(dir, "flat.mp4"), "-c", "copy", join(dir, `${name}.mp4`)]);
            assert.deepEqual(size(join(dir, `${name}.mp4`)), want);
            const edit = join(dir, `${name}.edit.json`);
            writeFileSync(edit, JSON.stringify({ version: 1, input: `${name}.mp4` }));
            const { output } = await render(edit);
            assert.deepEqual(size(output), want);
            // The same picture as a player shows, and nothing turned twice.
            const shot = (f: string) => ff(["-i", f, "-frames:v", "1", "-vf", "scale=8:8:flags=area,format=gray", "-f", "rawvideo", "pipe:1"]);
            const [a, b] = [shot(join(dir, `${name}.mp4`)), shot(output)];
            assert.ok(a.every((v, i) => Math.abs(v - b[i]!) < 12), `${[...a]} / ${[...b]}`);
        }
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});
