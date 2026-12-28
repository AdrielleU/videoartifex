import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { FFMPEG } from "../src/ffmpeg.ts";
import { render } from "../src/render.ts";
import { startUi } from "../src/ui/server.ts";

const skip = spawnSync(FFMPEG, ["-version"]).status === 0 ? false : "needs ffmpeg";
const ff = (args: string[]) => {
    const r = spawnSync(FFMPEG, ["-hide_banner", "-nostdin", "-v", "error", "-y", ...args], { maxBuffer: 64 * 1024 * 1024 });
    assert.equal(r.status, 0, r.stderr.toString());
    return r.stdout;
};

test("sound or picture that starts late in the recording stays that much later", { skip }, async () => {
    const dir = mkdtempSync(join(tmpdir(), "videoartifex-sync-"));
    const ui = await startUi({ dir, port: 0 });
    try {
        // Flash and beep, each 2 s into its own stream.
        ff(["-f", "lavfi", "-i", "color=black:s=64x36:r=30:d=5,drawbox=c=white:t=fill:enable='gte(t,2)*lt(t,2.2)'", "-c:v", "libx264", "-pix_fmt", "yuv420p", join(dir, "v.mov")]);
        ff(["-f", "lavfi", "-i", "aevalsrc='0.5*sin(2*PI*1000*t)*between(t,2,2.2)':s=48000:d=5", "-c:a", "aac", join(dir, "s.mov")]);
        for (const [name, vLate, aLate] of [["even", 0, 0], ["late-sound", 0, 1], ["late-picture", 1, 0]] as const) {
            ff(["-itsoffset", String(vLate), "-i", join(dir, "v.mov"), "-itsoffset", String(aLate), "-i", join(dir, "s.mov"), "-map", "0:v", "-map", "1:a", "-c", "copy", join(dir, `${name}.mp4`)]);
            const edit = join(dir, `${name}.edit.json`);
            writeFileSync(edit, JSON.stringify({ version: 1, input: `${name}.mp4` }));
            const { output } = await render(edit);
            const gray = ff(["-i", output, "-vf", "fps=30,scale=1:1:flags=area,format=gray", "-f", "rawvideo", "pipe:1"]);
            const pcm = ff(["-i", output, "-map", "0:a:0", "-ac", "1", "-ar", "8000", "-f", "s16le", "pipe:1"]);
            const flash = gray.findIndex(v => v > 128) / 30;
            let beep = -1;
            for (let i = 0; i + 1 < pcm.length && beep < 0; i += 2) if (Math.abs(pcm.readInt16LE(i)) > 4000) beep = i / 16000;
            assert.ok(Math.abs(flash - (2 + vLate)) < 0.05, `${name}: flash at ${flash}`);
            assert.ok(Math.abs(beep - (2 + aLate)) < 0.05, `${name}: beep at ${beep}`);
            const { rate, peaks } = await (await fetch(`${ui.url}/api/peaks?v=${name}.mp4`)).json() as { rate: number; peaks: string };
            const wave = Buffer.from(peaks, "base64").findIndex(v => v > 60) / rate;
            assert.ok(Math.abs(wave - (2 + aLate)) < 0.05, `${name}: waveform at ${wave}`);
        }
    } finally {
        ui.close();
        rmSync(dir, { recursive: true, force: true });
    }
});
