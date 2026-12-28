import { closeSync, openSync, readSync } from "node:fs";
import { extname } from "node:path";

/** Files taken as videos, by their ending. ffmpeg reads them all; what comes out is always an MP4. */
export const VIDEO = new Set([
    ".mp4", ".mov", ".mkv", ".webm", ".m4v",
    ".avi", ".divx", ".wmv", ".asf", ".flv", ".f4v", ".mpg", ".mpeg", ".vob", ".ts", ".mts", ".m2ts",
    ".3gp", ".3g2", ".ogv", ".mxf", ".dv",
]);

export const isVideoName = (name: string) => VIDEO.has(extname(name).toLowerCase());

/** Whether a file found in a folder is a video. `.ts` and `.mts` are also program code, so those are looked into. */
export function isVideoFile(path: string): boolean {
    if (!isVideoName(path)) return false;
    if (!/\.m?ts$/i.test(path)) return true;
    const head = Buffer.alloc(5);
    try {
        const fd = openSync(path, "r");
        try { if (readSync(fd, head, 0, 5, 0) < 5) return false; } finally { closeSync(fd); }
    } catch {
        return false;
    }
    // Every packet starts with 0x47, on camcorders after a 4-byte time.
    const text = /^[\x20-\x7e\s]+$/.test(head.toString("latin1"));
    return !text && (head[0] === 0x47 || head[4] === 0x47);
}
