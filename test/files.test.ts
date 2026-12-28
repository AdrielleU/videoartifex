import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test, type TestContext } from "node:test";
import { deleteFiles, listFiles, renameFiles } from "../src/ui/files.ts";
import { startUi } from "../src/ui/server.ts";

const NONE = new Set<string>();

/** A folder with the given files; objects are written as JSON, null as the file's own name. */
function folder(t: TestContext, files: Record<string, unknown> = {}): string {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "videoartifex-files-")));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    for (const [name, data] of Object.entries(files)) writeFileSync(join(dir, name), data === null ? name : typeof data === "string" ? data : JSON.stringify(data));
    return dir;
}
/** Everything in a folder, to see that nothing changed. */
const all = (dir: string) => Object.fromEntries(readdirSync(dir).sort().map(n => [n, lstatSync(join(dir, n)).isSymbolicLink() ? "link" : readFileSync(join(dir, n), "utf8")]));
const json = (dir: string, name: string) => JSON.parse(readFileSync(join(dir, name), "utf8"));
const status = (code: number, message?: RegExp) => (e: Error & { status?: number }) => { assert.equal(e.status, code, e.message); if (message) assert.match(e.message, message); return true; };
const edit = (input: string, more = {}) => ({ version: 1, input, ...more });
const seq = (...inputs: string[]) => ({ version: 1, kind: "sequence", items: inputs.map(input => ({ input })) });

const WORK = { "demo.edit.json": edit("demo.mp4"), "demo.analysis.json": { version: 1, input: "demo.mp4" }, "demo.transcript.json": { words: [] }, "demo.beats.json": null, "demo.edited.mp4": null, "demo.preview.mp4": null, ".partial-demo.edited.mp4": null };
const STRANGERS = {
    "demo-2.mp4": null, "demo-2.edit.json": edit("demo-2.mp4"), "demo.final.mp4": null, "demo.final.edit.json": edit("demo.final.mp4"), "demo.final.edited.mp4": null,
    "demo": null, "demo.md": null, "demo.edit.json.bak": null, "mydemo.mp4": null, ".partial-demo-2.edited.mp4": null, "demo.edited.mp4.txt": null,
};

test("delete takes exactly the video's own files", t => {
    const dir = folder(t, { "demo.mp4": null, ...WORK, ...STRANGERS });
    const strangers = all(folder(t, STRANGERS));
    const list = listFiles(dir, "demo.mp4");
    assert.deepEqual(list.work.map(f => f.name).sort(), Object.keys(WORK).sort());
    assert.equal(list.original.size, 8);
    assert.deepEqual([list.kept, list.usedBy, list.notes], [[], [], []]);
    deleteFiles(dir, "demo.mp4", "work", NONE);
    assert.deepEqual(all(dir), { ...strangers, "demo.mp4": "demo.mp4" });
    assert.deepEqual(deleteFiles(dir, "demo.mp4", "all", NONE), ["demo.mp4"]);
    assert.deepEqual(all(dir), strangers);
});

test("delete keeps what another video also has or uses, and says so", t => {
    const dir = folder(t, { "demo.mp4": null, "demo.mov": null, ...WORK, "demo.edit.json": edit("demo.mov") });
    const list = listFiles(dir, "demo.mp4");
    assert.deepEqual(list.work.map(f => f.name), ["demo.analysis.json"], "only the analysis names demo.mp4 itself");
    assert.match(list.kept.find(k => k.name === "demo.edit.json")!.why, /belongs to demo\.mov/);
    assert.match(list.kept.find(k => k.name === "demo.edited.mp4")!.why, /demo\.mov/);
    assert.deepEqual(deleteFiles(dir, "demo.mp4", "all", NONE), ["demo.analysis.json", "demo.mp4"]);
    // The last one with the name takes the rest along.
    deleteFiles(dir, "demo.mov", "all", NONE);
    assert.deepEqual(readdirSync(dir), []);

    // A combined video of the same name writes the same exports.
    const both = folder(t, { "demo.mp4": null, "demo.edited.mp4": null, "demo.edit.json": edit("demo.mp4"), "demo.sequence.json": seq("x.mp4") });
    assert.deepEqual(deleteFiles(both, "demo.mp4", "all", NONE), ["demo.edit.json", "demo.mp4"]);
    assert.deepEqual(readdirSync(both).sort(), ["demo.edited.mp4", "demo.sequence.json"]);

    // Another video's edit, a transcript another edit uses, an export that is a clip elsewhere.
    const used = folder(t, {
        "clip.mp4": null, "clip.edit.json": edit("long.mp4"), "clip.transcript.json": null, "clip.edited.mp4": null, "clip.preview.mp4": null,
        "long.mp4": null, "long.edit.json": edit("long.mp4", { captions: { transcript: "./clip.transcript.json" } }), "mix.sequence.json": seq("clip.edited.mp4"),
    });
    assert.deepEqual(listFiles(used, "clip.mp4").kept.map(k => k.name), ["clip.edit.json", "clip.transcript.json", "clip.edited.mp4"]);
    assert.deepEqual(deleteFiles(used, "clip.mp4", "all", NONE), ["clip.preview.mp4", "clip.mp4"]);
    assert.match(listFiles(used, "long.mp4").notes.join(), /clip\.edit\.json is also an edit/);
});

test("delete never follows output.path or a link, and leaves clips alone", t => {
    const outside = folder(t, { "precious.mp4": null });
    const dir = folder(t, { "a.mp4": null, "a.edit.json": edit("a.mp4", { output: { path: join(outside, "precious.mp4") } }), "b.mp4": null, "b.edit.json": edit("b.mp4", { output: { path: "a.mp4" } }) });
    symlinkSync(join(outside, "precious.mp4"), join(dir, "link.mp4"));
    symlinkSync(join(outside, "precious.mp4"), join(dir, "a.edited.mp4"));
    symlinkSync(outside, join(dir, "folder.mp4"));
    mkdirSync(join(dir, "real.mp4"));
    assert.match(listFiles(dir, "a.mp4").notes.join(), /precious\.mp4\. That file is never deleted/);
    assert.equal(listFiles(dir, "link.mp4").original.link, true);
    deleteFiles(dir, "link.mp4", "all", NONE);
    deleteFiles(dir, "folder.mp4", "all", NONE);
    deleteFiles(dir, "b.mp4", "all", NONE);
    assert.ok(existsSync(join(dir, "a.mp4")), "b's output.path is not deleted");
    deleteFiles(dir, "a.mp4", "all", NONE);
    assert.deepEqual(all(outside), { "precious.mp4": "precious.mp4" });
    assert.throws(() => deleteFiles(dir, "real.mp4", "all", NONE), status(404));
    assert.deepEqual(readdirSync(dir), ["real.mp4"]);

    const mix = folder(t, { "a.mp4": null, "b.mp4": null, "a.edited.mp4": null, "mix.sequence.json": seq("a.mp4", "b.mp4"), "mix.edited.mp4": null, "mix.preview.mp4": null, "mix-2.sequence.json": seq("b.mp4") });
    deleteFiles(mix, "mix.sequence.json", "work", NONE);
    assert.deepEqual(readdirSync(mix).sort(), ["a.edited.mp4", "a.mp4", "b.mp4", "mix-2.sequence.json", "mix.sequence.json"]);
    deleteFiles(mix, "mix.sequence.json", "all", NONE);
    assert.deepEqual(readdirSync(mix).sort(), ["a.edited.mp4", "a.mp4", "b.mp4", "mix-2.sequence.json"]);
});

test("a video in a combined video can't lose its original", t => {
    for (const [what, content] of Object.entries({
        plain: seq("x.mp4", "demo.mp4"), dotted: seq("./demo.mp4"), "through a link": seq("alias.mp4"),
        "half-written": `{"items": [{"input": "demo.mp4"`, "missing fields": { items: [null, {}, { input: 3 }, { input: "demo.mp4" }] },
    })) {
        const dir = folder(t, { "demo.mp4": null, "demo.edit.json": edit("demo.mp4"), "mix.sequence.json": content });
        symlinkSync("demo.mp4", join(dir, "alias.mp4"));
        assert.deepEqual(listFiles(dir, "demo.mp4").usedBy, ["mix.sequence.json"], what);
        assert.throws(() => deleteFiles(dir, "demo.mp4", "all", NONE), status(409, /mix\.sequence\.json/));
        assert.ok(existsSync(join(dir, "demo.edit.json")), "refused before anything was deleted");
        deleteFiles(dir, "demo.mp4", "work", NONE);
        writeFileSync(join(dir, "mix.sequence.json"), JSON.stringify(seq("mydemo.mp4", "sub/demo.mp4")));
        deleteFiles(dir, "demo.mp4", "all", NONE);
    }
});

test("only plain names of videos and combined videos in the folder", t => {
    const root = folder(t);
    const dir = join(root, "in");
    mkdirSync(join(dir, "sub"), { recursive: true });
    for (const p of ["../out.mp4", "sub/a.mp4", ".hidden.mp4", "a.mp4", "a.edited.mp4", "notes.md", "a.edit.json"]) writeFileSync(join(dir, p), "x");
    const before = [all(join(dir, "sub")), readdirSync(dir), readdirSync(root)];
    for (const bad of ["", ".", "..", "../out.mp4", "sub/a.mp4", "sub", "./a.mp4", join(dir, "a.mp4"), ".hidden.mp4", "a.edited.mp4", "notes.md", "a.edit.json", "a.mp4\0", "a.mp4/"]) {
        assert.throws(() => deleteFiles(dir, bad, "all", NONE), status(400), bad);
        assert.throws(() => renameFiles(dir, bad, "b.mp4", NONE), status(400), bad);
    }
    assert.throws(() => deleteFiles(dir, "gone.mp4", "all", NONE), status(404));
    for (const what of [null, "", "everything"]) assert.throws(() => deleteFiles(dir, "a.mp4", what, NONE), status(400));
    for (const bad of ["", ".mp4", "../b.mp4", "sub/b.mp4", "sub\\b.mp4", ".b.mp4", "b.mov", "b", "b.MP4", "b\n.mp4", " b.mp4", "b.edited.mp4", "b.preview.mp4", "a.mp4", `${"é".repeat(120)}.mp4`]) {
        assert.throws(() => renameFiles(dir, "a.mp4", bad, NONE), status(400), bad);
    }
    assert.deepEqual([all(join(dir, "sub")), readdirSync(dir), readdirSync(root)], before);
});

const PROJECT = {
    "demo.mp4": null, ...WORK, ...STRANGERS,
    "demo.edit.json": edit("demo.mp4", { captions: { transcript: "demo.transcript.json" }, output: { path: "demo.edited.mp4" } }),
    "demo.analysis.json": { version: 1, input: "demo.mp4", transcript: "demo.transcript.json" },
    "mix.sequence.json": { ...seq("demo-2.mp4", "demo.mp4", "./demo.mp4", "sub/demo.mp4", "demo.edited.mp4"), script: "demo.md" },
    "other.edit.json": edit("demo.mp4", { output: { path: "other.mp4" } }),
    "broken.sequence.json": `{"items": [{"input": "demo-2.mp4"`,
};

test("rename moves the video's own files and corrects the names inside every file", t => {
    const dir = folder(t, PROJECT);
    chmodSync(join(dir, "mix.sequence.json"), 0o640);
    const { names, kept } = renameFiles(dir, "demo.mp4", "It's new.mp4", NONE);
    assert.equal(names["demo.edit.json"], "It's new.edit.json");
    assert.deepEqual(kept, []);
    const now = all(dir);
    for (const n of Object.keys(WORK)) { assert.ok(!(n in now), n); assert.ok(n.replace("demo", "It's new") in now, n); }
    for (const [n, text] of Object.entries(all(folder(t, STRANGERS)))) assert.equal(now[n], text, n);
    assert.deepEqual(json(dir, "It's new.edit.json"), edit("It's new.mp4", { captions: { transcript: "It's new.transcript.json" }, output: { path: "It's new.edited.mp4" } }));
    assert.deepEqual(json(dir, "It's new.analysis.json"), { version: 1, input: "It's new.mp4", transcript: "It's new.transcript.json" });
    assert.deepEqual(json(dir, "mix.sequence.json"), { ...seq("demo-2.mp4", "It's new.mp4", "./It's new.mp4", "sub/demo.mp4", "It's new.edited.mp4"), script: "demo.md" });
    assert.equal(lstatSync(join(dir, "mix.sequence.json")).mode & 0o777, 0o640);
    assert.equal(json(dir, "other.edit.json").input, "It's new.mp4");
    assert.equal(now["It's new.mp4"], "demo.mp4");
    assert.ok(!readdirSync(dir).some(n => n.startsWith(".rename-")));

    renameFiles(dir, "mix.sequence.json", "final.sequence.json", NONE);
    assert.ok(existsSync(join(dir, "final.sequence.json")) && !existsSync(join(dir, "mix.sequence.json")));
});

test("a rename that fails at any step leaves everything as it was", t => {
    const dir = folder(t, PROJECT);
    const before = all(dir);
    let steps = 0;
    for (let fail = 0; ; fail++) {
        let n = 0;
        try {
            renameFiles(dir, "demo.mp4", "new.mp4", NONE, (a, b) => { if (n++ === fail) throw Object.assign(new Error("no"), { code: "EIO" }); renameSync(a, b); });
            steps = n;
            break;
        } catch (e) {
            status(500, /EIO.*Everything is as it was/)(e as Error);
            assert.deepEqual(all(dir), before, `failing at step ${fail}`);
        }
    }
    assert.equal(steps, 8 + 2 * 4, "8 files moved, 4 rewritten in two moves each");
    assert.ok(existsSync(join(dir, "new.mp4")));
});

test("rename never overwrites, and refuses what it can't do completely", t => {
    const refuse = (files: Record<string, unknown>, to: string, message: RegExp, more?: (dir: string) => void, busy: Set<string> = NONE) => {
        const dir = folder(t, { "demo.mp4": null, "demo.edit.json": edit("demo.mp4"), ...files });
        more?.(dir);
        const before = all(dir);
        assert.throws(() => renameFiles(dir, "demo.mp4", to, busy), status(409, message));
        assert.deepEqual(all(dir), before);
    };
    refuse({ "new.mp4": null }, "new.mp4", /already a new\.mp4/);
    refuse({ "new.edit.json": null }, "new.mp4", /new\.edit\.json/);
    refuse({ "new.edited.mp4": null }, "new.mp4", /new\.edited\.mp4/);
    refuse({ "new.mov": null }, "new.mp4", /new\.mov/);
    refuse({ "new.sequence.json": seq("x.mp4") }, "new.mp4", /new\.sequence\.json/);
    refuse({}, "new.mp4", /already a new\.mp4/, dir => symlinkSync("nowhere", join(dir, "new.mp4")));
    refuse({ "mix.sequence.json": `{"items": [{"input": "demo.mp4"` }, "new.mp4", /mix\.sequence\.json has an error/);
    refuse({}, "new.mp4", /alias\.mp4 is a link/, dir => symlinkSync("demo.mp4", join(dir, "alias.mp4")));
    const outside = folder(t, { "mix.json": seq("demo.mp4") });
    refuse({}, "new.mp4", /mix\.sequence\.json is a link/, dir => symlinkSync(join(outside, "mix.json"), join(dir, "mix.sequence.json")));
    refuse({ "mix.sequence.json": seq("demo.mp4") }, "new.mp4", /in use/, undefined, new Set(["mix.sequence.json"]));
    refuse({}, "new.mp4", /in use/, undefined, new Set(["demo.mp4"]));

    // demo.mov keeps what can't be told apart.
    const dir = folder(t, { "demo.mp4": null, "demo.mov": null, ...WORK });
    assert.deepEqual(renameFiles(dir, "demo.mp4", "new.mp4", NONE).kept, ["demo.transcript.json", "demo.beats.json", "demo.edited.mp4", "demo.preview.mp4", ".partial-demo.edited.mp4"]);
    assert.deepEqual(readdirSync(dir).filter(n => n.startsWith("new")).sort(), ["new.analysis.json", "new.edit.json", "new.mp4"]);
});

/** A 2 s test video, made once. */
function video(file: string, seconds = 2) {
    const r = spawnSync("ffmpeg", ["-nostdin", "-v", "error", "-y", "-f", "lavfi", "-i", `testsrc2=s=320x180:r=30:d=${seconds}`, "-f", "lavfi", "-i", `aevalsrc=0.4*sin(2*PI*440*t):s=48000:d=${seconds}`, "-c:v", "libx264", "-preset", "ultrafast", "-c:a", "aac", file], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
}
const sleep = (ms: number) => new Promise(ok => setTimeout(ok, ms));
interface JobInfo { done: boolean; error?: string; log: string[] }
async function finished(url: string): Promise<JobInfo> {
    for (let i = 0; i < 600; i++) {
        const { job } = await (await fetch(`${url}/api/videos`)).json() as { job: JobInfo };
        if (job.done) return job;
        await sleep(50);
    }
    throw new Error("the job never ended");
}

test("only DELETE and PUT change anything, no other site is let in, and running jobs are left alone", async t => {
    const dir = folder(t, { "mix.sequence.json": seq("a.mp4", "b.mp4") });
    video(join(dir, "a.mp4"), 4);
    for (const n of ["b.mp4", "c.mp4"]) writeFileSync(join(dir, n), readFileSync(join(dir, "a.mp4")));
    const ui = await startUi({ dir, port: 0 });
    t.after(() => ui.close());
    const call = (method: string, path: string, headers = {}) => fetch(ui.url + path, { method, headers });

    const before = readdirSync(dir);
    for (const path of ["/api/files?name=c.mp4&what=all", "/api/rename?name=c.mp4&to=d.mp4"]) {
        for (const method of ["GET", "POST", "HEAD", "OPTIONS", "PATCH"]) {
            const r = await call(method, path, { "X-HTTP-Method-Override": "DELETE", "Access-Control-Request-Method": path.includes("rename") ? "PUT" : "DELETE" });
            assert.deepEqual([...r.headers.keys()].filter(h => h.startsWith("access-control")), [], `${method} ${path}`);
            if (method !== "GET" || path.includes("rename")) assert.equal(r.status, 404, `${method} ${path}`);
            const other = await call(method, path, { Origin: "http://evil.example" });
            assert.deepEqual([...other.headers.keys()].filter(h => h.startsWith("access-control")), [], `${method} ${path}`);
            if (method !== "GET" && method !== "HEAD") assert.equal(other.status, 403, `${method} ${path} from another site`);
        }
    }
    for (const [method, path] of [["DELETE", "/api/files?name=c.mp4&what=all"], ["PUT", "/api/rename?name=c.mp4&to=d.mp4"]] as const) {
        assert.equal((await call(method, path, { Origin: "http://evil.example" })).status, 403);
    }
    assert.equal((await call("DELETE", "/api/rename?name=c.mp4&to=d.mp4")).status, 404);
    assert.equal((await call("PUT", "/api/files?name=c.mp4&what=all")).status, 404);
    assert.deepEqual(readdirSync(dir), before);

    const run = (v: string, action: string) => fetch(`${ui.url}/api/run?v=${v}&action=${action}`, { method: "POST", body: "{}" });
    assert.equal((await run("c.mp4", "c.mp4")).status, 400);
    // While the combined video renders, neither it nor its clips can go; an unrelated video can.
    assert.equal((await run("mix.sequence.json", "render")).status, 200);
    for (const n of ["mix.sequence.json", "a.mp4", "b.mp4"]) {
        assert.equal((await call("DELETE", `/api/files?name=${n}&what=work`)).status, 409, n);
        assert.equal((await call("PUT", `/api/rename?name=${n}&to=z${n}`)).status, 409, n);
    }
    assert.equal((await call("PUT", "/api/rename?name=c.mp4&to=d.mp4")).status, 200);
    assert.equal((await call("DELETE", "/api/files?name=d.mp4&what=all")).status, 200);
    assert.equal((await finished(ui.url)).error, undefined);
    assert.ok(existsSync(join(dir, "mix.edited.mp4")));

    // Afterwards they can, and every open page hears of it.
    const events = await fetch(`${ui.url}/api/events`);
    const heard = (async () => {
        let text = "";
        for await (const chunk of events.body!) { text += Buffer.from(chunk).toString(); if (text.includes('"deleted"')) return text; }
        return text;
    })();
    assert.equal((await call("PUT", "/api/rename?name=a.mp4&to=first.mp4")).status, 200);
    assert.deepEqual(json(dir, "mix.sequence.json").items, [{ input: "first.mp4" }, { input: "b.mp4" }]);
    assert.equal((await call("DELETE", "/api/files?name=first.mp4&what=all")).status, 409);
    assert.equal((await call("DELETE", "/api/files?name=mix.sequence.json&what=all")).status, 200);
    assert.match(await heard, /"type":"renamed".*"first\.mp4"/);
    assert.deepEqual(readdirSync(dir).sort(), ["b.mp4", "first.mp4"]);

    // A page still saving a deleted sequence doesn't bring it back; making a new one works.
    const save = (q: string) => fetch(`${ui.url}/api/sequence?${q}s=mix.sequence.json`, { method: "PUT", body: JSON.stringify(seq("b.mp4")) });
    assert.equal((await save("existing&")).status, 404);
    assert.equal((await save("")).status, 200);
});

test("the ui command prints no file names, the page still gets them", async t => {
    const dir = folder(t, { "Quokka notes.md": "# Hello" });
    const bin = folder(t);
    // Stands in for whisper: a python3 that prints its arguments, like a traceback would, and fails when told to.
    writeFileSync(join(bin, "python3"), `#!/bin/sh\n[ "$1" = "-c" ] && exit 0\necho "trouble with $*" >&2\necho "$*"\n[ -e "${bin}/fail" ] && exit 1\necho '{"words": []}' > "$3"\n`, { mode: 0o755 });
    video(join(bin, "source.mp4"));
    const cli = spawn(process.execPath, [join(import.meta.dirname, "../src/cli.ts"), "ui", dir, "--port", "0"], { env: { ...process.env, PATH: bin + delimiter + process.env.PATH }, stdio: ["ignore", "pipe", "pipe"] });
    t.after(() => cli.kill());
    let printed = "";
    for (const s of [cli.stdout, cli.stderr]) s.on("data", d => { printed += d; });
    let url: string | undefined;
    for (let i = 0; i < 200 && !url; i++) { await sleep(50); url = /http:\S+/.exec(printed)?.[0]; }
    assert.ok(url, printed);

    const q = encodeURIComponent;
    const upload = (name: string, body: BodyInit) => fetch(`${url}/api/upload?name=${q(name)}`, { method: "PUT", body });
    const run = async (v: string, action: string, body = {}) => {
        const r = await fetch(`${url}/api/run?v=${q(v)}&action=${q(action)}`, { method: "POST", body: JSON.stringify(body) });
        assert.equal(r.status, 200, await r.text());
        return finished(url!);
    };
    assert.equal((await upload("Zebra one.mp4", readFileSync(join(bin, "source.mp4")))).status, 200);
    assert.equal((await upload("Zebra bad.mp4", "not a video")).status, 200);
    assert.equal((await upload("Zebra.exe", "x")).status, 400);
    assert.equal((await run("Zebra one.mp4", "analyze")).error, undefined);
    const good = await run("Zebra one.mp4", "render");
    assert.match(good.log.join("\n"), /rendered Zebra one\.edited\.mp4/, "the page has the name");
    assert.match((await run("Zebra bad.mp4", "render")).error!, /Zebra bad\.mp4/);
    assert.equal((await run("Mongoose.sequence.json", "assemble", { videos: ["Zebra one.mp4"] })).error, undefined);
    assert.equal((await run("Mongoose.sequence.json", "preview")).error, undefined);
    writeFileSync(join(dir, "Mongoose.sequence.json"), JSON.stringify({ ...seq("Zebra one.mp4"), captions: { font: "Arial" }, output: { fps: 7 } }));
    assert.match((await run("Mongoose.sequence.json", "render")).error!, /fps 7/);
    const combined = await fetch(`${url}/api/combine`, { method: "POST", body: JSON.stringify({ videos: ["Zebra one.mp4"], name: "Ocelot" }) });
    assert.equal(combined.status, 200, await combined.text());
    assert.equal((await fetch(`${url}/api/files?name=${q("Ocelot.sequence.json")}&what=all`, { method: "DELETE" })).status, 200);
    // Whisper failing: its own words go to the page.
    rmSync(join(dir, "Zebra one.transcript.json"));
    writeFileSync(join(bin, "fail"), "");
    assert.match((await run("Zebra one.mp4", "analyze")).error!, /trouble with .*Zebra one/);
    // A render that ffmpeg itself gives up on, with paths in its message.
    writeFileSync(join(dir, "Zebra one.edit.json"), JSON.stringify(edit("Zebra one.mp4", { output: { path: "Walrus/none/x.mp4" } })));
    assert.match((await run("Zebra one.mp4", "render")).error!, /Walrus/);
    assert.equal((await fetch(`${url}/api/run?v=${q("Zebra one.mp4")}&action=${q("Zebra")}`, { method: "POST" })).status, 400);
    const renamed = await fetch(`${url}/api/rename?name=${q("Zebra one.mp4")}&to=${q("Giraffe.mp4")}`, { method: "PUT" });
    assert.equal(renamed.status, 200, await renamed.text());
    assert.equal((await fetch(`${url}/api/files?name=${q("Giraffe.mp4")}&what=all`, { method: "DELETE" })).status, 409);
    for (const n of ["Mongoose.sequence.json", "Giraffe.mp4", "Zebra bad.mp4"]) assert.equal((await fetch(`${url}/api/files?name=${q(n)}&what=all`, { method: "DELETE" })).status, 200, n);
    assert.equal((await fetch(`${url}/file/${q("Giraffe.mp4")}`)).status, 404);
    // A file that can't be opened ends that download, not the program.
    chmodSync(join(dir, "Quokka notes.md"), 0);
    await fetch(`${url}/file/${q("Quokka notes.md")}`).then(r => r.text()).catch(() => { });
    assert.equal((await fetch(`${url}/api/videos`)).status, 200);
    assert.deepEqual(readdirSync(dir), ["Quokka notes.md"]);

    await sleep(100);
    const lines = printed.replace(dir, "<folder>");
    assert.doesNotMatch(lines, /zebra|quokka|ocelot|mongoose|giraffe|walrus|\.mp4|\.json|videoartifex-/i);
    for (const line of [/^upload done$/m, /^render started$/m, /^render done in \d+\.\d s$/m, /^render failed: .*fps 7/m, /^render failed: .*No such file/m, /^analyze failed: .*trouble with/m, /^rename done$/m, /^delete done$/m]) assert.match(lines, line);
});
