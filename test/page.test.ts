import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";

test("the page's script parses, and every element it looks up by id exists", () => {
    const html = readFileSync(new URL("../src/ui/page.html", import.meta.url), "utf8");
    const script = /<script type="module">([\s\S]*?)<\/script>/.exec(html)![1]!;
    const r = spawnSync(process.execPath, ["--input-type=module", "--check"], { input: script.replaceAll("__LIB_EXT__", ".js"), encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    const ids = new Set([...html.matchAll(/\bid(?:="|: ")([\w-]+)"/g)].map(m => m[1]!));
    const missing = [...script.matchAll(/\$\("([\w-]+)"\)/g)].map(m => m[1]!).filter(id => !ids.has(id));
    assert.deepEqual(missing, []);
});
