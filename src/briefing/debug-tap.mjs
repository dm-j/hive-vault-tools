// Debug capture of inference traffic. OFF unless a directory is given. When on, the full request sent to the model and the
// model's reply are written as files, one pair per call, so a person can read what the briefer actually saw.
//
// This writes conversation content to disk, which the rest of the system deliberately never does (vault-conventions
// section 10: metadata only in logs). It is a debugging tool: never default, never on in production; `hive verify` asserts
// it is off unless the deployment declares it. Files are mode 0600; only the newest `keep` are retained.
import fs from "node:fs";
import path from "node:path";

export const noTap = { request() {}, response() {} };

export function createInferenceTap(dir, who, { keep = 200, now = () => new Date() } = {}) {
  if (!dir) return noTap;
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  let seq = 0;
  for (const f of fs.readdirSync(dir)) {
    const n = Number(/^(\d+)-/.exec(f)?.[1]);
    if (Number.isFinite(n) && n > seq) seq = n;
  }
  console.error(JSON.stringify({ t: now().toISOString(), svc: "debug-tap", who, dir, warning: "inference requests and replies are being written to disk (debug only; contains conversation content)" }));
  const write = (kind, body) => {
    try {
      fs.writeFileSync(path.join(dir, `${String(seq).padStart(6, "0")}-${kind}.json`), JSON.stringify({ t: now().toISOString(), who, ...body }, null, 2), { mode: 0o600 });
    } catch (e) { console.error(JSON.stringify({ svc: "debug-tap", error: String(e.message).slice(0, 120) })); }
  };
  const prune = () => {
    try { const files = fs.readdirSync(dir).sort(); for (const f of files.slice(0, Math.max(0, files.length - keep))) fs.rmSync(path.join(dir, f), { force: true }); } catch {}
  };
  return {
    request(payload, model) { seq++; write("request", { model: model?.id, payload }); prune(); },
    response(message) { write("response", { message }); prune(); },
  };
}
