// Yearly digests: one section per quarter, made from that quarter's quarterly digest and citing its month sections. Engine: rollup.mjs.
import path from "node:path";
import { pendingSections } from "./monthly.mjs";
import { currentMap } from "./vault-map.mjs";
import { quarterly, quarterlyRel, quarterOf, MONTHS } from "./quarterly.mjs";
import { rollup, periodFiles } from "./rollup.mjs";

export const yearlyRel = (map, year, writer) => `${map.yearly}/${year}/${writer}.md`;
const num = (quarter) => quarter.slice(6);

export const yearly = rollup({
  level: "year", variant: "yearly", unit: "quarters", prompt: "yearly.md", tool: "submit_quarter", sentences: 5, words: 150, periodRe: /^\d{4}$/,
  rel: yearlyRel, childRel: quarterlyRel, periodOf: (q) => q.slice(0, 4),
  fileTitle: (y) => y,
  title: (q) => `Q${num(q)} ${q.slice(0, 4)}`,
  sectionId: (q) => `q${num(q)}`,
  childOfId: (id, content) => (/^q[1-4]$/.test(id) ? `${/^year: (\d{4})/m.exec(content)?.[1]}-Q${id.slice(1)}` : null),
  childFiles: (root, writers, { map = currentMap(), prefix = "" }) => periodFiles(path.join(root, map.quarterly), /^\d{4}-Q[1-4]$/, writers, prefix),
  childSections: (content) => quarterly.parse(content).sections,
  anchor: (month) => MONTHS[Number(month.slice(5, 7)) - 1].toLowerCase(),
  over: (quarter, today) => quarter < quarterOf(today.slice(0, 7)),
  // A quarter waits for both levels under it.
  behind: (root, writers, o) => new Set([...quarterly.pending(root, writers, { ...o, all: true }).map((s) => `${s.writer}|${quarterOf(s.child)}`),
    ...pendingSections(root, writers, { ...o, all: true }).map((s) => `${s.writer}|${quarterOf(s.month)}`)]),
  childOfDate: (date) => quarterOf(date.slice(0, 7)),
  firstDay: (q) => `${q.slice(0, 4)}-${String((Number(num(q)) - 1) * 3 + 1).padStart(2, "0")}-01`,
});
