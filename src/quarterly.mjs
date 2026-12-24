// Quarterly digests: one section per month, made from that month's monthly digest and citing its week sections. Engine: rollup.mjs.
import path from "node:path";
import { monthlyRel, parseMonthly, pendingSections } from "./monthly.mjs";
import { currentMap } from "./vault-map.mjs";
import { rollup, periodFiles } from "./rollup.mjs";

export const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const nameOf = (month) => MONTHS[Number(month.slice(5, 7)) - 1];
export const quarterOf = (month) => `${month.slice(0, 4)}-Q${Math.ceil(Number(month.slice(5, 7)) / 3)}`;
export const quarterlyRel = (map, quarter, writer) => `${map.quarterly}/${quarter.slice(0, 4)}/${quarter}/${writer}.md`;

export const quarterly = rollup({
  level: "quarter", variant: "quarterly", unit: "months", prompt: "quarterly.md", tool: "submit_month", sentences: 5, words: 120, periodRe: /^\d{4}-Q[1-4]$/,
  rel: quarterlyRel, childRel: monthlyRel, periodOf: quarterOf,
  fileTitle: (q) => `${q.slice(0, 4)} ${q.slice(5)}`,
  title: (m) => `${nameOf(m)} ${m.slice(0, 4)}`,
  sectionId: (m) => nameOf(m).toLowerCase(),
  childOfId: (id, content) => { const n = MONTHS.findIndex((m) => m.toLowerCase() === id); return n < 0 ? null : `${/^quarter: (\d{4})/m.exec(content)?.[1]}-${String(n + 1).padStart(2, "0")}`; },
  childFiles: (root, writers, { map = currentMap(), prefix = "" }) => periodFiles(path.join(root, map.monthly), /^\d{4}-\d{2}$/, writers, prefix),
  childSections: (content) => parseMonthly(content).sections,
  anchor: (monday) => `week-${monday}`,
  over: (month, today) => month < today.slice(0, 7),
  behind: (root, writers, o) => new Set(pendingSections(root, writers, { ...o, all: true }).map((s) => `${s.writer}|${s.month}`)),
  childOfDate: (date) => date.slice(0, 7),
  firstDay: (month) => `${month}-01`,
});
