import { readFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, extname } from "node:path";

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const FILE = /(?:[^\s'"`<>|:]*\/)?[^\s'"`<>|:/]+\.(?:mp4|mov|mkv|webm|m4v|avi|json|md|txt|wav|ass|m4a|mp3)\b/gi;
/**
 * What ffmpeg tells about a video before the error: title, place, camera, date,
 * length and any other tag ("  key : value", also continued on more lines). Only
 * the lines on the kind of picture and sound stay, as many errors hang on them.
 */
const ABOUT = /^(Input #|Output #|\s+[^\s:#[(][^:#[(]*:(\s|$)|\s+:\s)/;
const MAX = 3000;

/**
 * An error as one line for the log: what went wrong, without the names of
 * videos and folders. `names` are those that can appear in it; anything else
 * that looks like a file of ours goes too.
 */
export function describeError(e: unknown, dir: string, names: Iterable<string> = []): string {
    const own = e instanceof Error && !["Error", "TypeError", "RangeError", "ReferenceError", "SyntaxError"].includes(e.constructor.name);
    // Our own errors say what is wrong; for the rest, where it happened is what helps.
    let text = e instanceof Error ? (own ? e.message : e.stack || e.message) : String(e);
    text = text.split(/\r?\n/).filter(l => l.trim() && !ABOUT.test(l)).join(" | ");

    for (const [path, shown] of [[dir, "<folder>"], [tmpdir(), "<temp>"], [homedir(), "~"]] as const)
        if (path.length > 1) text = text.replaceAll(path, shown);
    const known = new Set<string>();
    for (const n of names) for (const part of [n, ...n.split(/[\\/]/)]) {
        known.add(part);
        known.add(basename(part, extname(part)));
        // "talk.edit.json" is about "talk".
        known.add(part.replace(/\.(edit|edited|preview|sequence|analysis|transcript|beats)\.\w+$/, ""));
    }
    const all = [...known].filter(n => n.trim().length > 1 && n !== "..").flatMap(n => [n, encodeURIComponent(n), encodeURI(n)]);
    for (const n of [...new Set(all)].sort((a, b) => b.length - a.length))
        text = text.replace(new RegExp(`(?<![\\p{L}\\p{N}])${escape(n)}(?![\\p{L}\\p{N}])`, "giu"), "<video>");
    text = text.replace(FILE, "<video>").replace(/[\x00-\x1f\x7f]+/g, " ").trim();
    return text.length > MAX ? `${text.slice(0, MAX / 2)} … ${text.slice(-MAX / 2)}` : text;
}

/** File names written inside an edit or sequence file, which errors about it can repeat. */
export function namesInside(file: string): string[] {
    const found: string[] = [];
    const look = (v: unknown, key = "") => {
        if (typeof v === "string") { if (/^(input|path|transcript|title|name|script|line)$/.test(key)) found.push(v); }
        else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) look(x, Array.isArray(v) ? key : k);
    };
    try { look(JSON.parse(readFileSync(file, "utf8"))); } catch { /* missing or broken: nothing to add */ }
    return found;
}
