import { chmodSync, lstatSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, join, resolve } from "node:path";
import { sequenceStem } from "../sequence.ts";
import { isVideoName } from "../formats.ts";
import { HttpError, isOutput, isSequenceFile } from "./server.ts";

/**
 * Deleting and renaming in the web UI. These touch people's originals, so a
 * file only belongs to a video by the exact names the program itself gives
 * (`<stem>.edit.json` and so on), never because a name starts the same.
 */

export interface FileInfo {
    name: string;
    size: number;
    /** A symbolic link: only the link is ever deleted or renamed, not what it points at. */
    link?: true;
}

export interface FileList {
    name: string;
    /** The video, or the sequence file of a combined video. */
    original: FileInfo;
    /** Edit, analysis, transcript, beats, exports and unfinished exports. */
    work: FileInfo[];
    /** Files with this video's naming that stay, and why. */
    kept: { name: string; why: string }[];
    /** Combined videos that use this video: they block deleting the original. */
    usedBy: string[];
    notes: string[];
}

type Json = Record<string, unknown>;

/** An edit, sequence or analysis file, with the places in it that name other files. */
interface Doc {
    name: string;
    data: Json | null;
    text: string;
    refs: { at: Json; key: string }[];
}

/** Names in the folder that a running job uses; those can't be deleted or renamed. */
export type Busy = ReadonlySet<string>;

const isPartial = (name: string) => name.startsWith(".partial-");
const isJson = (v: unknown): v is Json => typeof v === "object" && v !== null;
const stemOf = (name: string) => (isSequenceFile(name) ? sequenceStem(name) : basename(name, extname(name)));
const isProject = (name: string) => !name.startsWith(".") && (isSequenceFile(name) || (isVideoName(name) && !isOutput(name)));

/** Every file the program may write for a video or a combined video, whether it exists or not. */
export function workNames(name: string): string[] {
    const s = stemOf(name);
    const exports = [`${s}.edited.mp4`, `${s}.preview.mp4`];
    const data = isSequenceFile(name) ? [] : ["edit", "analysis", "transcript", "beats"].map(k => `${s}.${k}.json`);
    return [...data, ...exports, ...exports.map(e => `.partial-${e}`)];
}

const real = (p: string): string | null => {
    try { return realpathSync(p); } catch { return null; }
};
/** The path with links in its folder part resolved, but not a link in the last part. */
const canon = (p: string) => join(real(dirname(p)) ?? dirname(p), basename(p));

function readDocs(dir: string, names: Iterable<string>): Doc[] {
    const docs: Doc[] = [];
    for (const name of names) {
        if (name.startsWith(".") || !/\.(edit|analysis|sequence)\.json$/.test(name)) continue;
        const p = join(dir, name);
        let text: string;
        try {
            if (!statSync(p).isFile()) continue;
            text = readFileSync(p, "utf8");
        } catch {
            continue;
        }
        const refs: Doc["refs"] = [];
        const add = (at: unknown, key: string) => { if (isJson(at) && typeof at[key] === "string") refs.push({ at, key }); };
        let data: Json | null = null;
        try {
            const d: unknown = JSON.parse(text);
            data = isJson(d) ? d : null;
        } catch { /* half-written or broken: see mentions() */ }
        if (data) {
            if (isSequenceFile(name)) for (const item of Array.isArray(data.items) ? data.items : []) add(item, "input");
            else add(data, "input");
            add(data, "transcript");
            add(data.captions, "transcript");
            add(data.output, "path");
        }
        docs.push({ name, data, text, refs });
    }
    return docs;
}

/** Whether a file that isn't valid JSON still seems to name this one: better to refuse once too often. */
const mentions = (d: Doc, name: string) => {
    const quoted = JSON.stringify(name).slice(1);
    return !d.data && (d.text.includes(`"${quoted}`) || d.text.includes(`/${quoted}`));
};

/** Whether a name written in one of the files means `target`, also through a link to it. */
function means(dir: string, value: unknown, target: string): boolean {
    if (typeof value !== "string") return false;
    const p = resolve(dir, value);
    return canon(p) === target || real(p) === target;
}

function look(folder: string, name: string) {
    const dir = realpathSync(folder);
    if (name !== basename(name) || !isProject(name)) throw new HttpError(400, "bad file name");
    const names = new Set(readdirSync(dir));
    const info = (n: string): FileInfo | null => {
        const s = names.has(n) ? lstatSync(join(dir, n), { throwIfNoEntry: false }) : undefined;
        if (!s || !(s.isFile() || s.isSymbolicLink())) return null;
        return { name: n, size: s.size, ...(s.isSymbolicLink() ? { link: true as const } : {}) };
    };
    const original = info(name);
    if (!original) throw new HttpError(404, `${name} not found`);

    const self = join(dir, name);
    const docs = readDocs(dir, names);
    const candidates = workNames(name);
    // demo.mp4, demo.mov and demo.sequence.json all call their export demo.edited.mp4.
    const others = [...names].filter(n => n !== name && isProject(n) && stemOf(n) === stemOf(name));
    /** Why a file with this video's naming isn't (only) this video's, or null. */
    const foreign = (n: string): string | null => {
        const sharers = others.filter(o => workNames(o).includes(n));
        const input = /\.(edit|analysis)\.json$/.test(n) ? docs.find(d => d.name === n)?.data?.input : undefined;
        if (typeof input === "string") {
            if (means(dir, input, self)) return null;
            if (n.endsWith(".edit.json") || sharers.length) return `it belongs to ${input}`;
        }
        return sharers.length ? `${sharers.join(" and ")} has the same name for it` : null;
    };
    return { dir, names, info, original, self, docs, candidates, foreign };
}

/** What deleting this video or combined video would delete, and what it would leave. */
export function listFiles(folder: string, name: string): FileList {
    const { dir, names, info, original, self, docs, candidates, foreign } = look(folder, name);
    const work: FileInfo[] = [];
    const kept: FileList["kept"] = [];
    const own = new Set([name, ...candidates.filter(c => !foreign(c))]);
    for (const c of candidates) {
        const f = info(c);
        if (!f) continue;
        const users = docs.filter(d => !own.has(d.name) && (d.refs.some(r => means(dir, r.at[r.key], join(dir, c))) || mentions(d, c)));
        const why = foreign(c) ?? (users.length ? `${users.map(d => d.name).join(" and ")} uses it` : null);
        if (why) kept.push({ name: c, why });
        else work.push(f);
    }

    const uses = (d: Doc) => d.refs.some(r => r.key === "input" && means(dir, r.at[r.key], self)) || mentions(d, name);
    const users = docs.filter(d => !own.has(d.name) && uses(d)).map(d => d.name);
    const notes: string[] = [];
    for (const u of users.filter(n => n.endsWith(".edit.json"))) notes.push(`${u} is also an edit of this video. It stays, but needs the original.`);
    for (const d of docs) {
        const out = own.has(d.name) && isJson(d.data?.output) ? d.data.output.path : undefined;
        if (typeof out === "string" && !candidates.some(c => means(dir, out, join(dir, c)))) notes.push(`The export is set to go to ${out}. That file is never deleted here.`);
    }
    const frames = `${stemOf(name)}.frames`;
    if (!isSequenceFile(name) && names.has(frames)) notes.push(`The folder ${frames} with snapshots stays.`);
    return { name, original, work, kept, usedBy: users.filter(isSequenceFile), notes };
}

function refuseBusy(busy: Busy, names: string[]) {
    const n = names.find(x => busy.has(x));
    if (n) throw new HttpError(409, `${n} is in use by a job that is still running. Try again when it is done.`);
}

/** Deletes the work files, and with "all" the original after them. Returns the names that are gone. */
export function deleteFiles(folder: string, name: string, what: string | null, busy: Busy): string[] {
    if (what !== "work" && what !== "all") throw new HttpError(400, "what must be work or all");
    const list = listFiles(folder, name);
    if (what === "all" && list.usedBy.length) throw new HttpError(409, `${name} is used by ${list.usedBy.join(" and ")}. Take it out of there first.`);
    const gone = [...list.work.map(f => f.name), ...(what === "all" ? [name] : [])];
    refuseBusy(busy, [name, ...gone]);
    const done: string[] = [];
    for (const n of gone) {
        try {
            unlinkSync(join(folder, n));
        } catch (e) {
            if ((e as NodeJS.ErrnoException).code !== "ENOENT") {
                // The original goes last, so it is still there.
                throw new HttpError(500, `Couldn't delete ${n} (${(e as NodeJS.ErrnoException).code}). ${done.length ? `Already deleted: ${done.join(", ")}.` : "Nothing was deleted."}`);
            }
        }
        done.push(n);
    }
    return done;
}

function checkNewName(name: string, to: string) {
    const ext = isSequenceFile(name) ? ".sequence.json" : extname(name);
    if (!to || to !== basename(to) || /[\x00-\x1f\x7f/\\]/.test(to) || to.startsWith(".") || to !== to.trim()) throw new HttpError(400, "That name can't be used: no slashes, and no dot at the start.");
    if (process.platform === "win32" && /[<>:"|?*]/.test(to)) throw new HttpError(400, `A name can't contain < > : " | ? *`);
    if (!to.endsWith(ext) || to === ext) throw new HttpError(400, `The name must keep its ending ${ext}`);
    if (!isProject(to) || isSequenceFile(to) !== isSequenceFile(name)) throw new HttpError(400, "names ending in .edited.mp4 or .preview.mp4 are reserved for renders");
    // Room for the longest name made from it: .partial-<stem>.preview.mp4, 255 bytes on most disks.
    if (Buffer.byteLength(stemOf(to)) > 200) throw new HttpError(400, "That name is too long.");
    if (to === name) throw new HttpError(400, "That is already its name.");
}

/**
 * Renames a video or combined video with its own work files, and corrects
 * their names inside every edit, analysis and sequence in the folder. All
 * checks and all writing come before the first change; the change itself is
 * only renames, taken back in reverse if one fails. `move` is there for tests.
 */
export function renameFiles(folder: string, name: string, to: string, busy: Busy, move: (from: string, to: string) => void = renameSync): { names: Record<string, string>; kept: string[] } {
    const { dir, names, info, self, docs, candidates, foreign } = look(folder, name);
    checkNewName(name, to);
    const exists = (n: string) => names.has(n) || !!lstatSync(join(dir, n), { throwIfNoEntry: false });

    // The new name must be free for the video and for all files it may ever get.
    const targets = workNames(to);
    const taken = [to, ...targets].find(n => !isPartial(n) && exists(n)) ?? [...names].find(n => isProject(n) && n !== name && stemOf(n) === stemOf(to));
    if (taken) throw new HttpError(409, `${stemOf(to)} is taken: there is already a ${taken}. Pick another name.`);
    const alias = [...names].find(n => n !== name && info(n)?.link && real(join(dir, n)) === self);
    if (alias) throw new HttpError(409, `${alias} is a link to ${name} and would stop working.`);

    const renames = new Map([[name, to]]);
    const kept: string[] = [];
    candidates.forEach((c, i) => {
        if (foreign(c)) { if (info(c)) kept.push(c); }
        else if (!isPartial(c) || !exists(targets[i]!)) renames.set(c, targets[i]!);
    });
    const moves = [...renames].filter(([from]) => info(from));

    const rewrites: { name: string; text: string }[] = [];
    for (const d of docs) {
        const broken = moves.find(([from]) => mentions(d, from));
        if (broken) throw new HttpError(409, `${d.name} has an error in it and uses ${broken[0]}. Fix or delete ${d.name} first.`);
        let changed = false;
        for (const { at, key } of d.refs) {
            const value = at[key] as string;
            const p = canon(resolve(dir, value));
            const now = dirname(p) === dir ? renames.get(basename(p)) : undefined;
            if (!now) continue;
            // "./demo.mp4" and full paths keep their way of writing it.
            at[key] = value.endsWith(basename(p)) ? value.slice(0, value.length - basename(p).length) + now : now;
            changed = true;
        }
        if (!changed) continue;
        if (info(d.name)?.link) throw new HttpError(409, `${d.name} is a link and has the old name in it. Change it by hand first.`);
        rewrites.push({ name: d.name, text: d.name.endsWith(".analysis.json") ? JSON.stringify(d.data, null, 1) : JSON.stringify(d.data, null, 2) + "\n" });
    }
    refuseBusy(busy, [...moves.map(m => m[0]), ...rewrites.map(r => r.name)]);

    const steps: [from: string, to: string][] = moves.map(([a, b]) => [join(dir, a), join(dir, b)]);
    const fresh: string[] = [];
    const old: string[] = [];
    const undo: typeof steps = [];
    try {
        rewrites.forEach((r, i) => {
            const p = join(dir, r.name);
            const tmp = join(dir, `.rename-${process.pid}-${i}`);
            fresh.push(tmp);
            writeFileSync(tmp, r.text);
            chmodSync(tmp, statSync(p).mode);
            const final = join(dir, renames.get(r.name) ?? r.name);
            old.push(`${tmp}-old`);
            steps.push([final, `${tmp}-old`], [tmp, final]);
        });
        for (const [a, b] of steps) {
            // rename() replaces silently, so look once more: another program may have made the file.
            if (lstatSync(b, { throwIfNoEntry: false })) throw new Error(`${basename(b)} exists`);
            move(a, b);
            undo.push([b, a]);
        }
    } catch (e) {
        const stuck: string[] = [];
        for (const [a, b] of undo.reverse()) {
            try { renameSync(a, b); } catch { stuck.push(basename(a)); }
        }
        if (!stuck.length) for (const p of fresh) rmSync(p, { force: true });
        const code = (e as NodeJS.ErrnoException).code ?? (e as Error).message;
        throw new HttpError(500, `Couldn't rename ${name} (${code}). ${stuck.length ? `These could not be put back: ${stuck.join(", ")}.` : "Everything is as it was."}`);
    }
    for (const p of old) try { rmSync(p, { force: true }); } catch { /* a hidden copy is left; the rename itself is done */ }
    return { names: Object.fromEntries(renames), kept };
}

/** The files in this folder that a combined video uses. */
export function clipsOf(folder: string, sequence: string): string[] {
    const dir = realpathSync(folder);
    const doc = readDocs(dir, [sequence])[0];
    return (doc?.refs ?? []).filter(r => r.key === "input").flatMap(r => {
        const p = resolve(dir, r.at[r.key] as string);
        return [canon(p), real(p)].filter((x): x is string => !!x && dirname(x) === dir).map(x => basename(x));
    });
}
