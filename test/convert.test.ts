import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { FFMPEG, FFPROBE, probe } from "../src/ffmpeg.ts";
import { isVideoFile } from "../src/formats.ts";
import { startUi } from "../src/ui/server.ts";

const skip = spawnSync(FFMPEG, ["-version"]).status === 0 ? false : "needs ffmpeg";
const ff = (args: string[]) => {
    const r = spawnSync(FFMPEG, ["-hide_banner", "-v", "error", "-y", ...args], { maxBuffer: 1 << 28 });
    assert.equal(r.status, 0, String(r.stderr));
    return r.stdout;
};
const md5 = (file: string, stream: string) => ff(["-i", file, "-map", stream, "-c", "copy", "-f", "md5", "pipe:1"]).toString();

let dir: string;
// Four seconds with a flash and a beep at 2 s, to see that picture and sound stay together.
const source = (size: string, rate: number) => [
    "-f", "lavfi", "-i", `color=black:s=${size}:r=${rate}:d=4,drawbox=c=white:t=fill:enable='gte(t,2)*lt(t,2.2)'`,
    "-f", "lavfi", "-i", "aevalsrc='0.5*sin(2*PI*1000*t)*between(t,2,2.2)':s=48000:d=4"];
before(() => { dir = mkdtempSync(join(tmpdir(), "videoartifex-convert-")); });
after(() => rmSync(dir, { recursive: true, force: true }));

const KINDS: [string, string, number, string[]][] = [
    ["phone.mov", "128x72", 30, ["-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac"]],
    ["screen.mkv", "128x72", 30, ["-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "libopus"]],
    ["pro.mov", "128x72", 25, ["-c:v", "prores_ks", "-c:a", "pcm_s16le"]],
    ["old.avi", "128x72", 25, ["-c:v", "mpeg4", "-bf", "2", "-c:a", "libmp3lame"]],
    ["win.wmv", "128x72", 30, ["-c:v", "wmv2", "-c:a", "wmav2"]],
    ["web.flv", "128x72", 30, ["-c:v", "flv1", "-ar", "44100", "-c:a", "libmp3lame"]],
    ["disc.mpg", "352x288", 25, ["-c:v", "mpeg2video", "-c:a", "mp2"]],
    ["tv.ts", "128x72", 25, ["-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "ac3"]],
    ["camera.mts", "128x72", 25, ["-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "ac3", "-f", "mpegts", "-mpegts_m2ts_mode", "1"]],
    ["small.3gp", "176x144", 25, ["-c:v", "mpeg4", "-c:a", "aac"]],
];

test("any kind of video becomes a whole, playable MP4: converted, and as an export without an edit", { skip }, async () => {
    const folder = join(dir, "kinds");
    mkdirSync(folder);
    for (const [name, size, rate, args] of KINDS) ff([...source(size, rate), ...args, join(folder, name)]);
    const ui = await startUi({ dir: folder, port: 0 });
    try {
        const get = async (path: string, method = "GET") => await (await fetch(ui.url + path, { method, ...(method === "POST" ? { body: "{}" } : {}) })).json() as any;
        const run = async (name: string, action: string) => {
            assert.deepEqual(await get(`/api/run?v=${name}&action=${action}`, "POST"), { ok: true });
            for (;;) {
                const { job } = await get("/api/videos");
                if (job.done) { assert.equal(job.error, undefined, `${action} ${name}`); return job; }
                await new Promise(r => setTimeout(r, 50));
            }
        };
        assert.deepEqual((await get("/api/videos")).videos.map((v: any) => v.name), KINDS.map(k => k[0]).sort());
        for (const [name] of KINDS) {
            const stem = name.replace(/\..*/, "");
            const { made } = await run(name, "convert");
            assert.equal(made, `${stem}-converted.mp4`);
            await run(name, "render");
            assert.ok(!existsSync(join(folder, `${stem}.edit.json`)), "nobody asked for an automatic edit");
            for (const out of [made, `${stem}.edited.mp4`].map(n => join(folder, n))) {
                const media = probe(out), from = probe(join(folder, name));
                assert.ok(media.plainH264 && media.plainAac, `${out} is H.264 and AAC`);
                assert.ok(Math.abs(media.duration - 4) < 0.15, `${out} lasts ${media.duration}`);
                assert.deepEqual([media.width, media.height], [from.width, from.height]);
                const gray = ff(["-i", out, "-vf", "fps=50:start_time=0,scale=1:1:flags=area,format=gray", "-f", "rawvideo", "pipe:1"]);
                const pcm = ff(["-i", out, "-map", "0:a:0", "-af", "aresample=async=1:first_pts=0", "-ac", "1", "-ar", "8000", "-f", "s16le", "pipe:1"]);
                let beep = -1;
                for (let i = 0; i + 1 < pcm.length && beep < 0; i += 2) if (Math.abs(pcm.readInt16LE(i)) > 2000) beep = i / 16000;
                const flash = gray.findIndex(v => v > 128) / 50;
                assert.ok(Math.abs(flash - 2) < 0.1 && Math.abs(beep - flash) < 0.08, `${out}: flash at ${flash}, beep at ${beep}`);
            }
        }
        for (const stream of ["0:v:0", "0:a:0"]) assert.equal(md5(join(folder, "phone-converted.mp4"), stream), md5(join(folder, "phone.mov"), stream), "nothing is lost where nothing has to change");
        assert.equal(md5(join(folder, "screen-converted.mp4"), "0:v:0"), md5(join(folder, "screen.mkv"), "0:v:0"));
        assert.equal((await run("phone.mov", "convert")).made, "phone-converted-2.mp4", "an earlier file is never replaced");
        const up = await (await fetch(`${ui.url}/api/upload?name=phone.avi`, { method: "PUT", body: "x" })).json() as { name: string };
        assert.equal(up.name, "phone-2.avi", "not the edit and export of phone.mov");
    } finally {
        ui.close();
    }
});

test("the command line converts, and an edit written next to the open editor shows up in it", { skip }, async () => {
    const folder = join(dir, "cli");
    mkdirSync(folder);
    ff([...source("128x72", 25), "-c:v", "mpeg4", "-c:a", "libmp3lame", join(folder, "old.avi")]);
    const cli = (...args: string[]) => {
        const r = spawnSync(process.execPath, [join(import.meta.dirname, "../src/cli.ts"), ...args], { cwd: folder, encoding: "utf8" });
        assert.equal(r.status, 0, r.stderr);
    };
    const ui = await startUi({ dir: folder, port: 0 });
    const events = new AbortController();
    try {
        const stream = (await fetch(`${ui.url}/api/events`, { signal: events.signal })).body!.pipeThrough(new TextDecoderStream()).getReader();
        const told = async (name: string) => { for (let seen = ""; !seen.includes(name);) seen += (await stream.read()).value ?? assert.fail("closed"); };
        cli("convert", "old.avi");
        await told("old-converted.mp4");
        cli("convert", "old.avi");
        assert.ok(existsSync(join(folder, "old-converted-2.mp4")), "an earlier file is never replaced");
        writeFileSync(join(folder, "old-converted.edit.json"), JSON.stringify({ version: 1, input: "old-converted.mp4", keep: [{ start: 1, end: 3 }], captions: false }));
        await told("old-converted.edit.json");
        const project = await (await fetch(`${ui.url}/api/project?v=old-converted.mp4`)).json() as { edit: { keep: unknown } };
        assert.deepEqual(project.edit.keep, [{ start: 1, end: 3 }]);
        cli("render", "old-converted.edit.json");
        assert.ok(Math.abs(probe(join(folder, "old-converted.edited.mp4")).duration - 2) < 0.1);
    } finally {
        events.abort();
        ui.close();
    }
});

test("squeezed and interlaced pictures come out in their real shape, whole pictures only", { skip }, async () => {
    const folder = join(dir, "dvd");
    mkdirSync(folder);
    ff(["-f", "lavfi", "-i", "testsrc2=s=720x576:r=50:d=2,interlace,setsar=64/45", "-c:v", "mpeg2video", "-flags", "+ildct+ilme", "-b:v", "6M", join(folder, "dvd.vob")]);
    const media = probe(join(folder, "dvd.vob"));
    assert.deepEqual([media.width, media.height, media.interlaced], [1024, 576, true]);
    const { render, plainEdit } = await import("../src/render.ts");
    const out = (await render(plainEdit(join(folder, "dvd.vob")))).output;
    const r = JSON.parse(spawnSync(FFPROBE, ["-v", "error", "-of", "json", "-show_streams", out], { encoding: "utf8" }).stdout).streams[0];
    assert.deepEqual([r.width, r.height, r.sample_aspect_ratio, r.field_order], [1024, 576, "1:1", "progressive"]);
});

test("a recording that doesn't say how long it is, and program code that ends in .ts", { skip }, () => {
    const folder = join(dir, "odd");
    mkdirSync(folder);
    const made = spawnSync(FFMPEG, ["-v", "error", ...source("128x72", 30), "-c:v", "libvpx", "-c:a", "libopus", "-f", "webm", "pipe:1"], { maxBuffer: 1 << 28 });
    writeFileSync(join(folder, "live.webm"), made.stdout);
    assert.ok(Math.abs(probe(join(folder, "live.webm")).duration - 4) < 0.1);
    for (const code of ["GET = 1;", "import x", "", "G"]) {
        writeFileSync(join(folder, "code.ts"), code);
        assert.equal(isVideoFile(join(folder, "code.ts")), false, code);
    }
    copyFileSync(join(folder, "live.webm"), join(folder, "copy.webm"));
    assert.deepEqual(readdirSync(folder).filter(n => isVideoFile(join(folder, n))).sort(), ["copy.webm", "live.webm"]);
});
