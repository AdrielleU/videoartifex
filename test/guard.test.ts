import assert from "node:assert/strict";
import { mkdtempSync, existsSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { startUi } from "../src/ui/server.ts";

/** fetch() won't let a test choose Host, Origin or Sec-Fetch-Site. */
const ask = (url: string, method: string, headers: Record<string, string> = {}) => new Promise<number>((ok, fail) => {
    const r = request(url, { method, headers }, res => { res.resume(); res.on("end", () => ok(res.statusCode!)); });
    r.on("error", fail);
    r.end();
});

test("another website can neither change anything here nor pose as this page", async () => {
    const dir = mkdtempSync(join(tmpdir(), "videoartifex-guard-"));
    writeFileSync(join(dir, "a.mp4"), "x");
    const local = await startUi({ dir, port: 0 });
    const shared = await startUi({ dir, port: 0, host: "0.0.0.0" });
    try {
        const port = new URL(local.url).port;
        const del = `${local.url}/api/files?name=a.mp4&what=all`;
        for (const headers of [{ Origin: "https://evil.example" }, { Origin: "null" }, { "Sec-Fetch-Site": "cross-site" }, { "Sec-Fetch-Site": "same-site" }] as Record<string, string>[]) {
            assert.equal(await ask(del, "DELETE", headers), 403, JSON.stringify(headers));
            assert.equal(await ask(`${local.url}/api/run?v=a.mp4&action=plan`, "POST", headers), 403);
        }
        // A name of its own that points at 127.0.0.1 looks "same origin" to the browser.
        const posing = { Host: `evil.example:${port}`, Origin: `http://evil.example:${port}`, "Sec-Fetch-Site": "same-origin" };
        assert.equal(await ask(`${local.url}/api/videos`, "GET", posing), 403);
        assert.equal(await ask(del, "DELETE", posing), 403);
        assert.ok(existsSync(join(dir, "a.mp4")));

        assert.equal(await ask(`${local.url}/api/videos`, "GET", { Host: `[::1]:${port}` }), 200);
        // Behind a proxy the page has the proxy's name.
        const proxied = shared.url.replace("localhost", "127.0.0.1");
        assert.equal(await ask(`${proxied}/api/videos`, "GET", { Host: "video.example" }), 200);
        assert.equal(await ask(`${proxied}/api/files?name=a.mp4&what=all`, "DELETE", { Host: "video.example", Origin: "https://evil.example" }), 403);
        assert.equal(await ask(`${proxied}/api/files?name=a.mp4&what=all`, "DELETE", { Host: "video.example", Origin: "https://video.example", "Sec-Fetch-Site": "same-origin" }), 200);
        assert.ok(!existsSync(join(dir, "a.mp4")));
    } finally {
        local.close();
        shared.close();
        rmSync(dir, { recursive: true, force: true });
    }
});
