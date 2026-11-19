import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInferenceTap, noTap } from "../src/briefing/debug-tap.mjs";

test("off without a directory; nothing is written or created", () => {
  assert.equal(createInferenceTap(undefined, "x"), noTap);
  assert.equal(createInferenceTap("", "x"), noTap);
});

test("pairs of files, private mode, newest N kept, numbering continues across restarts", () => {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "tap-")), "d");
  const quiet = console.error; console.error = () => {};
  try {
    let tap = createInferenceTap(dir, "briefer:m", { keep: 4 });
    for (let i = 1; i <= 3; i++) { tap.request({ messages: [{ content: `req ${i}` }] }, { id: "m" }); tap.response({ content: `res ${i}` }); }
    assert.deepEqual(fs.readdirSync(dir).sort(), ["000002-request.json", "000002-response.json", "000003-request.json", "000003-response.json"]);
    const req = JSON.parse(fs.readFileSync(path.join(dir, "000003-request.json"), "utf8"));
    assert.equal(req.payload.messages[0].content, "req 3");
    assert.equal(fs.statSync(path.join(dir, "000003-request.json")).mode & 0o777, 0o600);
    tap = createInferenceTap(dir, "briefer:m", { keep: 4 });
    tap.request({}, { id: "m" });
    assert.ok(fs.existsSync(path.join(dir, "000004-request.json")));
  } finally { console.error = quiet; }
});
