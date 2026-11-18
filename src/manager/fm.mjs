// Frontmatter rendering and safe file writes (manager-owned files only).
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { parseFrontmatter } from "../vault.mjs";

const needsQuote = (v) => /(^[\s>|*&!%@`'"#-])|(:\s)|(\s#)|(\s$)/.test(v) && !/^[{\[]/.test(v);

export function renderValue(v) {
  if (Array.isArray(v)) return null; // handled by caller
  const s = String(v);
  return needsQuote(s) ? JSON.stringify(s) : s;
}

export function renderFrontmatter(obj) {
  const lines = ["---"];
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined || v === null) continue;
    if (Array.isArray(v)) {
      if (v.length === 0) lines.push(`${k}: []`);
      else { lines.push(`${k}:`); for (const x of v) lines.push(`  - ${renderValue(x)}`); }
    } else lines.push(`${k}: ${renderValue(v)}`);
  }
  lines.push("---");
  return lines.join("\n") + "\n";
}

export function splitDoc(text) {
  const fm = parseFrontmatter(text);
  return { data: fm.data, body: fm.body };
}

export function writeAtomic(abs, text) {
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  const tmp = path.join(path.dirname(abs), `.${path.basename(abs)}.${process.pid}.${crypto.randomBytes(3).toString("hex")}.tmp`);
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, abs);
}

export function patchMeta(abs, patch) {
  const { data, body } = splitDoc(fs.readFileSync(abs, "utf8"));
  const next = { ...data };
  for (const [k, v] of Object.entries(patch)) next[k] = typeof v === "function" ? v(data[k]) : v;
  writeAtomic(abs, renderFrontmatter(next) + body);
  return next;
}
