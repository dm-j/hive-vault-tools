// The levels above the monthly (quarterly, yearly) work alike: one file per period per writer, one quoted section per child period, written from the child's
// digest. The model cites the child's sentences by number; code writes links to the child file and section they came from (every level cites the level below).
// The file is its own state: `covered` counts the child sentences each section was made from. Append-only.
import fs from "node:fs";
import path from "node:path";
import { appendFailures, loadBreaker, saveBreaker } from "./digest.mjs";
import { openSession as realOpen } from "./pi.mjs";
import { currentMap } from "./vault-map.mjs";
import { summarise } from "./weekly.mjs";
import { sentencesOf } from "./monthly.mjs";

const NOTHING = "> Nothing notable.";
const stamp = (d) => d.toISOString().replace(/\.\d+Z$/, "Z");
export const noExt = (rel) => rel.replace(/\.md$/, "");
const readIf = (f) => (fs.existsSync(f) ? fs.readFileSync(f, "utf8") : null);

/** An existing file as { covered: { child: { key: n } }, sections: { child: "> ..." } }. `childOfId(id, content)` maps a block id back to its child, or null. */
export function parseRollup(content, childOfId) {
  let covered = {}; try { covered = JSON.parse(/^covered: (.*)$/m.exec(content)?.[1] ?? "{}"); } catch { /* treated as empty */ }
  const sections = {};
  let cur = [];
  for (const line of content.split("\n")) {
    const id = /^\^([a-z0-9-]+)\s*$/.exec(line), child = id ? childOfId(id[1], content) : null;
    if (child) { sections[child] = cur.join("\n"); cur = []; }
    else if (line.startsWith(">")) cur.push(line);
  }
  return { covered, sections };
}

/** Child digests of this host's own writers, found as <base>/<year>/<period>/<writer>.md. */
export function periodFiles(base, periodRe, writers, prefix = "") {
  const own = new Set(writers), out = [];
  const ls = (d) => { try { return fs.readdirSync(d, { withFileTypes: true }); } catch { return []; } };
  for (const y of ls(base)) for (const p of ls(path.join(base, y.name))) {
    if (!periodRe.test(p.name)) continue;
    for (const f of ls(path.join(base, y.name, p.name))) {
      const writer = f.name.replace(/\.md$/, "");
      if (f.isFile() && f.name.endsWith(".md") && !f.name.startsWith(".") && (own.has(writer) || (prefix && writer.startsWith(prefix + "-")))) out.push({ child: p.name, writer });
    }
  }
  return out.sort((a, b) => (a.child + a.writer < b.child + b.writer ? -1 : 1));
}

export function rollup(spec) {
  const render = ({ period, writer, covered, sections, model, generated, map = currentMap() }) => {
    const children = Object.keys(sections).sort();
    const fm = ["---", "kind: digest", `level: ${spec.level}`, `${spec.level}: ${period}`, `writer: ${writer}`, `variant: ${spec.variant}`, `model: ${JSON.stringify(model ?? "")}`, `generated: ${generated}`,
      `${spec.unit}: ${children.length}`, `covered: ${JSON.stringify(covered)}`, "sources:", ...children.map((c) => `  - "[[${noExt(spec.childRel(map, c, writer))}]]"`), "---", "",
      `# ${spec.fileTitle(period)}`, ""];
    return fm.join("\n") + "\n" + children.map((c) => `${sections[c]}\n\n^${spec.sectionId(c)}\n`).join("\n");
  };
  const parse = (content) => parseRollup(content, spec.childOfId);

  /** The child's sentences not used yet, and the counts once they are. */
  const newLines = (root, { child, writer }, have, covered, map) => {
    const sections = spec.childSections(fs.readFileSync(path.join(root, spec.childRel(map, child, writer)), "utf8"));
    const lines = [], seen = {};
    for (const key of Object.keys(sections).sort()) {
      const all = sentencesOf(sections[key]);
      seen[key] = all.length;
      for (const text of all.slice(have ? (covered?.[key] ?? 0) : 0)) lines.push({ key, text });
    }
    return { lines, seen };
  };

  /** Child periods to write: over, with nothing left to write below, and missing or behind. Per writer the OLDEST and the NEWEST; `all` for a run by hand. */
  const pending = (root, writers, { today, map = currentMap(), prefix = "", all = false }) => {
    const behind = spec.behind(root, writers, { today, map, prefix }), due = [];
    for (const { child, writer } of spec.childFiles(root, writers, { map, prefix })) {
      if (!spec.over(child, today) || behind.has(`${writer}|${child}`)) continue;
      const before = readIf(path.join(root, spec.rel(map, spec.periodOf(child), writer))), old = before ? parse(before) : { covered: {}, sections: {} };
      const have = old.sections[child];
      if (!have || newLines(root, { child, writer }, have, old.covered[child], map).lines.length) due.push({ child, writer });
    }
    if (all) return due;
    const by = new Map();
    for (const s of due) (by.get(s.writer) ?? by.set(s.writer, []).get(s.writer)).push(s);
    return [...by.values()].flatMap((g) => (g.length > 1 ? [g[0], g[g.length - 1]] : g));
  };

  /** Write (or extend) one section. Returns { status: written | appended | unchanged | failed, rel, markdown }. dryRun writes nothing. */
  const section = async ({ root, section: s, model, routerUrl, map = currentMap(), open = realOpen, now = new Date(), backoffMs, sleep, skipModels, dryRun = false, prev }) => {
    const { child, writer } = s, period = spec.periodOf(child), rel = spec.rel(map, period, writer), abs = path.join(root, rel);
    const before = prev ?? readIf(abs), old = before ? parse(before) : { covered: {}, sections: {} };
    const have = old.sections[child], { lines, seen } = newLines(root, s, have, old.covered[child], map);
    if (have && !lines.length) return { status: "unchanged", rel };
    let text = "", used = model, attempts = [];
    if (lines.length) {
      const r = await summarise({ lines, writer, model, routerUrl, open, backoffMs, sleep, skipModels, prompt: spec.prompt, tool: spec.tool,
        words: spec.words, sentences: spec.sentences, level: spec.level, head: `Writer ${writer}, ${spec.title(child)}, ${lines.length} lines.` });
      if (!r.ok) return { status: "failed", rel, failure: r.failure, attempts: r.attempts };
      const target = noExt(spec.childRel(map, child, writer));
      text = r.sentences.map((x) => {
        const keys = [...new Set(x.refs.map((n) => lines[n - 1].key))].sort();
        return `${x.text.trim()} ${keys.map((k) => `[[${target}#^${spec.anchor(k)}]]`).join(" ")}`;
      }).join(" ");
      used = r.model; attempts = r.attempts;
    }
    const body = !have ? `> ## ${spec.title(child)}\n${text ? "> " + text : NOTHING}` : !text ? have : have.endsWith(NOTHING) ? have.slice(0, -NOTHING.length) + "> " + text : `${have}\n>\n> ${text}`;
    const markdown = render({ period, writer, covered: { ...old.covered, [child]: seen }, sections: { ...old.sections, [child]: body }, model: used, generated: stamp(now), map });
    if (!dryRun) { fs.mkdirSync(path.dirname(abs), { recursive: true }); fs.writeFileSync(abs, markdown); }
    return { status: have ? "appended" : "written", rel, markdown, attempts, usedModel: used };
  };

  /** A period as it would be written from nothing, with every child of it that is over. Writes nothing. */
  const preview = async ({ root, writers, prefix = "", writer, period, today, map = currentMap(), ...rest }) => {
    const children = spec.childFiles(root, writers, { map, prefix }).filter((f) => f.writer === writer && spec.periodOf(f.child) === period && spec.over(f.child, today)).map((f) => f.child);
    const failures = [];
    let markdown = render({ period, writer, covered: {}, sections: {}, model: rest.model, generated: stamp(new Date()), map });
    for (const child of children) {
      const r = await section({ ...rest, map, root, section: { child, writer }, dryRun: true, prev: markdown });
      if (r.status === "failed") failures.push({ section: child, ...r.failure });
      else if (r.markdown) markdown = r.markdown;
    }
    return { markdown: children.length ? markdown : null, failures };
  };

  /** The nightly pass. `date` picks the section holding that day. */
  const run = async ({ root, writers, prefix = "", today, model, routerUrl, map = currentMap(), open = realOpen, now = new Date(), all = false, date, failLog, backoffMs, sleep, breakerFile, breakerMs = 15 * 60e3 }) => {
    const breaker = breakerFile ? loadBreaker(breakerFile) : {}, skipModels = new Set(Object.entries(breaker).filter(([, v]) => Date.parse(v.until) > now.getTime()).map(([k]) => k));
    const wasOpen = new Set(skipModels), out = { written: 0, appended: 0, unchanged: 0, failed: 0, failures: [] };
    for (const s of pending(root, writers, { today, map, prefix, all: all || !!date }).filter((x) => !date || x.child === spec.childOfDate(date))) {
      const r = await section({ root, section: s, model, routerUrl, map, open, now, backoffMs, sleep, skipModels });
      const day = spec.firstDay(s.child);
      appendFailures(failLog, (r.attempts ?? []).map((a) => ({ at: stamp(new Date()), writer: s.writer, day, final: r.status === "failed" && a === r.attempts.at(-1), ...a })));
      out[r.status]++;
      if (r.status === "failed") out.failures.push({ writer: s.writer, day, class: r.failure?.class ?? "error", detail: r.failure?.detail });
    }
    const opened = [...skipModels].filter((m) => !wasOpen.has(m));
    if (breakerFile && opened.length) { for (const m of opened) breaker[m] = { until: new Date(now.getTime() + breakerMs).toISOString(), since: stamp(now) }; saveBreaker(breakerFile, breaker); }
    return out;
  };

  return { render, parse, pending, section, preview, run, firstDay: spec.firstDay, periodRe: spec.periodRe };
}
