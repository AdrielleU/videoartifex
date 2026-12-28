import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * What to undo if the program is closed halfway: stop ffmpeg, delete temp
 * folders and half-written files. Newest first, so ffmpeg stops before its
 * folder goes.
 */
const pending = new Set<() => void>();

process.on("exit", () => {
    for (const undo of [...pending].reverse()) {
        try { undo(); } catch { /* the others still get their turn */ }
    }
});

/** Runs `undo` if the program exits before the returned function is called. */
export function onExit(undo: () => void): () => void {
    pending.add(undo);
    return () => { pending.delete(undo); };
}

/** A temp folder that is also deleted when the program is closed. */
export function tempDir(prefix: string): { dir: string; remove: () => void } {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    const clear = () => rmSync(dir, { recursive: true, force: true });
    const done = onExit(clear);
    return { dir, remove: () => { done(); clear(); } };
}
