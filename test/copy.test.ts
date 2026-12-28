import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { saveText } from "../src/cleanup.ts";
import { FFMPEG, probe } from "../src/ffmpeg.ts";
import { render } from "../src/render.ts";

const skip = spawnSync(FFMPEG, ["-version"]).status === 0 ? false : "needs ffmpeg";
const ff = (args: string[]) => {
    const r = spawnSync(FFMPEG, ["-hide_banner", "-nostdin", "-v", "error", "-y", ...args], { maxBuffer: 64 * 1024 * 1024 });
    assert.equal(r.status, 0, r.stderr.toString());
    return r.stdout;
};

test("when only the sound changes, the picture is copied and the sound still lands where it should", { skip }, async () => {
    const dir = mkdtempSync(join(tmpdir(), "videoartifex-copy-"));
    try {
        const lavfi = ["-f", "lavfi", "-i", "color=black:s=64x36:r=30:d=12,drawbox=c=white:t=fill:enable='gte(t,6)*lt(t,6.2)'", "-f", "lavfi", "-i", "aevalsrc='0.5*sin(2*PI*1000*t)*between(t,6,6.2)':s=48000:d=12"];
        ff([...lavfi, "-c:v", "libx264", "-bf", "2", "-pix_fmt", "yuv420p", "-c:a", "aac", join(dir, "a.mp4")]);
        ff([...lavfi, "-c:v", "mpeg4", "-c:a", "aac", join(dir, "old.mp4")]);
        const picture = (file: string) => ff(["-i", file, "-map", "0:v:0", "-c", "copy", "-f", "md5", "pipe:1"]).toString();
        const exported = async (input: string, edit: object, preview = false) => {
            const file = join(dir, "x.edit.json");
            writeFileSync(file, JSON.stringify({ version: 1, input, ...edit }));
            return (await render(file, { preview })).output;
        };
        const source = join(dir, "a.mp4"), before = picture(source);
        assert.equal(probe(source).plainH264, true);
        for (const offset of [-4, 3.99]) {
            const out = await exported("a.mp4", { audio: { offset, volume: 0.5 } });
            assert.equal(picture(out), before, `offset ${offset}: the picture is the same, byte for byte`);
            assert.ok(Math.abs(probe(out).duration - 12) < 0.1);
            const gray = ff(["-i", out, "-vf", "fps=30:start_time=0,scale=1:1:flags=area,format=gray", "-f", "rawvideo", "pipe:1"]);
            const pcm = ff(["-i", out, "-map", "0:a:0", "-af", "aresample=async=1:first_pts=0", "-ac", "1", "-ar", "8000", "-f", "s16le", "pipe:1"]);
            let beep = -1;
            for (let i = 0; i + 1 < pcm.length && beep < 0; i += 2) if (Math.abs(pcm.readInt16LE(i)) > 2000) beep = i / 16000;
            assert.ok(Math.abs(gray.findIndex(v => v > 128) / 30 - 6) < 0.05);
            assert.ok(Math.abs(beep - 6 - offset) < 0.05, `beep at ${beep} for offset ${offset}`);
        }
        const audio = { offset: 1 };
        for (const edit of [{}, { audio: { volume: 1 } }]) assert.equal(picture(await exported("a.mp4", edit)), before, `nothing changed: ${JSON.stringify(edit)}`);
        for (const edit of [{ audio, keep: [{ start: 0, end: 8 }] }, { audio, output: { crf: 23 } }, { audio, output: { width: 36, height: 64 } }, { audio, zooms: [{ start: 1, end: 3, x: 0.5, y: 0.5, scale: 2 }] }])
            assert.notEqual(picture(await exported("a.mp4", edit)), before, JSON.stringify(edit));
        assert.notEqual(picture(await exported("a.mp4", { audio }, true)), before, "a preview is small");
        assert.equal(probe(await exported("old.mp4", { audio })).plainH264, true, "another kind of picture becomes H.264");
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test("saving a text file replaces it whole, keeps its rights and its link, and a failed save changes nothing", { skip: process.platform === "win32" }, () => {
    const dir = mkdtempSync(join(tmpdir(), "videoartifex-save-"));
    try {
        const file = join(dir, "a.json"), link = join(dir, "link.json");
        saveText(file, "one");
        chmodSync(file, 0o600);
        symlinkSync("a.json", link);
        saveText(link, "two");
        assert.equal(readFileSync(file, "utf8"), "two");
        assert.equal(statSync(file).mode & 0o777, 0o600);
        assert.ok(lstatSync(link).isSymbolicLink());
        mkdirSync(join(dir, ".save-a.json"));
        assert.throws(() => saveText(file, "three"));
        assert.equal(readFileSync(file, "utf8"), "two");
        rmSync(join(dir, ".save-a.json"), { recursive: true });
        assert.deepEqual(readdirSync(dir).sort(), ["a.json", "link.json"]);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});
