import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { FfmpegError } from "../src/ffmpeg.ts";
import { describeError, namesInside } from "../src/ui/errors.ts";
import { startUi } from "../src/ui/server.ts";

test("an error for the log keeps the reason and loses the names", () => {
    const names = ["Zebra trip (1).mp4", "Zebra trip (1).edit.json", "Ünal & co.mov"];
    const say = (e: unknown) => describeError(e, "/srv/clips", names);
    assert.equal(say(new FfmpegError("ffmpeg exited with 183:\n[in#0] Error opening input: Invalid data found when processing input\nInput #0, mov, from 'Zebra trip (1).mp4':\n  Metadata:\n    title           : My secret day\n                    : and night\n    com.apple.quicktime.location.ISO6709: +33.4-112.0/\n    my own tag      : secret\n  Duration: 00:00:03.00, start: 0.0\n  Stream #0:0[0x1](und): Video: hevc (Main 10), yuv420p10le, 1920x1080\nError opening input file /srv/clips/Zebra trip (1).mp4.")),
        "ffmpeg exited with 183: | [in#0] Error opening input: Invalid data found when processing input |   Stream #0:0[0x1](und): Video: hevc (Main 10), yuv420p10le, 1920x1080 | Error opening input file <folder>/<video>.");
    assert.equal(say(new FfmpegError("clip Zebra trip (1) and 'ünal & co' at http://x/file/Zebra%20trip%20(1).mp4?download")), "clip <video> and '<video>' at http://x/file/<video>?download");
    assert.equal(say(new FfmpegError("can't write Walrus/none/x.mp4: No such file")), "can't write <video>: No such file");
    const bug = say(new TypeError("x is not a function"));
    assert.match(bug, /^TypeError: x is not a function \| .*errors\.test\.ts:\d+/, "a bug says where it is");
    assert.doesNotMatch(say("one\r\ntwo\x1b[31m\x00three"), /[\x00-\x1f]/);
    assert.ok(say("y".repeat(99999)).length < 3100);
});

test("bugs in the server and in the page reach the log, a few times at most", async () => {
    const dir = mkdtempSync(join(tmpdir(), "videoartifex-errors-"));
    const lines: string[] = [];
    const ui = await startUi({ dir, port: 0, log: l => lines.push(l) });
    const tell = (body: string, headers = {}) => fetch(`${ui.url}/api/error`, { method: "POST", body, headers });
    try {
        writeFileSync(join(dir, "Quokka.mp4"), "not a video");
        assert.equal((await fetch(`${ui.url}/api/project?v=Quokka.mp4`)).status, 500);
        assert.match(lines.at(-1)!, /^error in GET \/api\/project: .*(Invalid data|moov)/);
        assert.equal((await fetch(`${ui.url}/api/project?v=none.mp4`)).status, 404);
        assert.equal(lines.length, 1, "asking for something that isn't there is no bug");

        assert.equal((await tell(JSON.stringify({ message: "TypeError: a is null in Quokka.mp4\nrender done" }))).status, 200);
        assert.equal(lines.at(-1), "page error: TypeError: a is null in <video> | render done");
        for (const body of ["", "{", "{}", '{"message":5}']) assert.equal((await tell(body)).status, 200);
        assert.equal(lines.length, 2);
        assert.equal((await tell('{"message":"x"}', { origin: "https://evil.example" })).status, 403);
        for (let i = 0; i < 30; i++) await tell(`{"message":"again ${i}"}`);
        assert.ok(lines.length <= 2 + 40 && lines.length < 32, `${lines.length} lines`);
        assert.doesNotMatch(lines.join("\n"), /quokka/i);
        writeFileSync(join(dir, "s.edit.json"), JSON.stringify({ input: "A b.mp4", output: { path: "c/d.mp4" }, captions: { transcript: "e.json", font: "Arial" } }));
        assert.deepEqual(namesInside(join(dir, "s.edit.json")), ["A b.mp4", "c/d.mp4", "e.json"]);
    } finally {
        ui.close();
        rmSync(dir, { recursive: true, force: true });
    }
});
