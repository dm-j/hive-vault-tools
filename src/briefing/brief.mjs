// Run a briefing: a Pi SDK session with read-only vault tools and a validating submit tool.
import fs from "node:fs";
import { rerank } from "./rank.mjs";
import { searchFacts } from "../facts.mjs";
import os from "node:os";
import path from "node:path";
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Vault } from "../vault.mjs";
import { currentMap, prefixOf } from "../vault-map.mjs";
import { QmdSearch } from "../search/qmd.mjs";
import { validateBriefing, renderBriefing } from "./validate.mjs";
import { createInferenceTap } from "./debug-tap.mjs";

const text = (t) => ({ content: [{ type: "text", text: t }], details: {} });
const here = path.dirname(new URL(import.meta.url).pathname);

export function seekerTools({ vault, searcher, context, format, state, maxToolCalls, maxSubmits }) {
  return (pi) => {
    const guardBudget = () => {
      if (++state.toolCalls > maxToolCalls) throw new Error("tool-call budget exhausted: call submit_briefing now with what you have");
    };
    pi.registerTool({
      name: "search_vault",
      label: "Search vault",
      description: "Search the vault's notes (knowledge pages, digests, sidecars of original documents; raw transcripts are not searched). `query` is what you are looking for, in a sentence or a few words. `keywords` (optional) are exact names or terms worth matching literally, one word each: people, places, products, identifiers. Results show block ids (^id) at the end of lines where present, so you can cite them.",
      parameters: Type.Object({
        query: Type.String({ description: "what you are looking for, in plain words" }),
        keywords: Type.Optional(Type.Array(Type.String(), { description: "exact names/terms, one word each" })),
        limit: Type.Optional(Type.Number({ description: "max results (default 8)" })),
        include_archived: Type.Optional(Type.Boolean({ description: "also search archived/superseded notes (default false)" })),
      }),
      async execute(_id, p) {
        guardBudget();
        const want = Math.min(p.limit ?? 8, 15);
        const found = await searcher.search(p.query, { keywords: p.keywords, limit: Math.min(want * 2, 30), includeArchived: !!p.include_archived });
        const r = rerank(found).slice(0, want);
        if (!r.length) return text("(no matches)");
        return text(r.map((x) => `${x.path}  [${x.kind}, ${x.status}${x.lastVerified ? ", verified " + x.lastVerified : ""}]\n${x.snippets.map((s) => "  | " + s).join("\n")}`).join("\n\n"));
      },
    });
    pi.registerTool({
      name: "facts_about",
      label: "Facts about",
      description: "Everything known about a named person, animal, place, organisation or project: CURRENT facts first, then superseded ones in date order (history). Each line ends with the fact's path: cite it as [[path]]. Prefer this to searching when the conversation names someone or something. `as_of` (YYYY-MM-DD) limits to what was true on that date.",
      parameters: Type.Object({ name: Type.String({ description: "the name as used (an alias is fine)" }), as_of: Type.Optional(Type.String()), limit: Type.Optional(Type.Number()) }),
      async execute(_id, p) {
        guardBudget();
        const lim = Math.min(p.limit ?? 12, 25);
        const hits = searchFacts(vault.root, "", { about: p.name, asOf: p.as_of, limit: lim, include: ["active", "superseded"] });
        if (!hits.length) return text(`(no facts about ${p.name}; try search_vault)`);
        return text(hits.map((h) => `[${h.status}] ${h.statement}${h.valid_from ? ` (from ${h.valid_from}${h.valid_to && h.valid_to !== h.valid_from ? " to " + h.valid_to : ""})` : ""} (${h.certainty ?? "CERTAIN"}) -> [[${h.path.replace(/\.md$/, "")}]]${h.superseded_by?.length ? `\n   superseded by ${h.superseded_by.join(", ")}` : ""}`).join("\n"));
      },
    });
    pi.registerTool({
      name: "read_wiki_path",
      label: "Read wiki path",
      description: "Read what a path in the vault points to: a whole note, a heading section, or a single block. Any form works: [[Dr Sarah Chen#^a1]], [text](Folder/Note.md#Heading), or a bare Folder/Note, with or without .md and with or without a leading slash.",
      parameters: Type.Object({ link: Type.String({ description: "a wikilink, a Markdown link or a bare path, e.g. [[Note#^block]] or Folder/Note#Heading" }) }),
      async execute(_id, p) {
        guardBudget();
        const r = vault.readLink(p.link);
        if (!r.ok) throw new Error(r.error);
        const head = `${r.path} (${r.kind}, status ${r.status})${r.notes.length ? " — " + r.notes.join("; ") : ""}`;
        return text(`${head}\n\n${r.text}`);
      },
    });
    pi.registerTool({
      name: "backlinks",
      label: "Backlinks",
      description: "List notes that link to a given note.",
      parameters: Type.Object({ note: Type.String({ description: "note name, alias or path" }) }),
      async execute(_id, p) {
        guardBudget();
        const r = vault.backlinks(p.note);
        if (!r.ok) throw new Error(r.error);
        return text(r.backlinks.length ? r.backlinks.join("\n") : "(none)");
      },
    });
    pi.registerTool({
      name: "submit_briefing",
      label: "Submit briefing",
      description: "Submit the finished briefing. It is checked mechanically (citations must resolve, every sentence cited, length limits, novelty). If rejected, you get the errors: fix them and submit again. Omit all sections if the vault has nothing new.",
      parameters: Type.Object({
        primary: Type.Optional(Type.Object({ paragraph: Type.String() })),
        secondary: Type.Optional(Type.Object({ bullets: Type.Array(Type.String()) })),
        tertiary: Type.Optional(Type.Object({ bullet: Type.String() })),
        see_also: Type.Optional(Type.Array(Type.String({ description: "extra wikilinks worth following, not already cited" }))),
      }),
      async execute(_id, p) {
        if (++state.submits > maxSubmits) throw new Error("too many rejected submissions");
        const v = validateBriefing(p, { vault, context, format });
        if (!v.ok) throw new Error("REJECTED:\n- " + v.errors.join("\n- "));
        state.accepted = p;
        return text("Accepted. You are done; reply with one word.");
      },
    });
  };
}

export function buildUserMessage({ turns, briefings, hint }) {
  const t = Array.isArray(turns) ? turns.map((x) => `${x.role ?? "?"}: ${x.text}`).join("\n") : String(turns ?? "");
  return [
    "<conversation_turns>", t, "</conversation_turns>", "",
    "<existing_briefings>", briefings || "(none)", "</existing_briefings>", "",
    hint ? `<hint>\n${hint}\n</hint>\n` : "",
    "Bring back a briefing as specified. Remember: new information only, every claim cited.",
  ].join("\n");
}

export async function runBriefing(request, opts = {}) {
  const started = Date.now();
  const vault = opts.vault ?? new Vault(opts.vaultRoot ?? process.env.VAULT_ROOT ?? "/vault");
  const modelId = opts.model ?? process.env.BRIEFER_MODEL ?? "role/cheap-worker";
  const routerUrl = opts.routerUrl ?? process.env.ROUTER_URL ?? "http://prefixrouter:8787";
  const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "seeker-"));
  fs.writeFileSync(path.join(agentDir, "models.json"), JSON.stringify({
    providers: { router: { baseUrl: routerUrl, api: "anthropic-messages", apiKey: "unused-router-holds-the-credential", models: [{ id: modelId }] } },
  }));
  const state = { toolCalls: 0, submits: 0, accepted: null };
  const qmdUrl = opts.qmdUrl ?? process.env.QMD_URL;
  const searcher = opts.searcher ? opts.searcher : qmdUrl
    ? new QmdSearch({ url: qmdUrl, vault, collections: (process.env.QMD_COLLECTIONS ?? "vault").split(",") })
    : { stats: { qmd: 0, fallback: 0 }, async search(q, o) { this.stats.fallback++; return vault.search(q, { ...o, exclude: [prefixOf(currentMap(), "transcripts")] }).map((x) => ({ ...x, via: "scan" })); } };
  const context = `${Array.isArray(request.turns) ? request.turns.map((x) => x.text).join("\n") : request.turns ?? ""}\n${request.briefings ?? ""}`;

  const modelRuntime = await ModelRuntime.create({ authPath: path.join(agentDir, "auth.json"), modelsPath: path.join(agentDir, "models.json") });
  await modelRuntime.setRuntimeApiKey("router", "unused");
  const model = modelRuntime.getModel("router", modelId);
  if (!model) throw new Error(`model ${modelId} not configured`);

  const systemPrompt = fs.readFileSync(path.join(here, "../../prompts/briefer.md"), "utf8")
    .replaceAll("{{secondaryBullets}}", String(request.format?.secondaryBullets ?? 5))
    .replaceAll("{{primaryWords}}", String(request.format?.primaryWords ?? 80));
  const loader = new DefaultResourceLoader({
    cwd: "/tmp", agentDir,
    extensionFactories: [seekerTools({ vault, searcher, context, format: request.format ?? {}, state, maxToolCalls: opts.maxToolCalls ?? 24, maxSubmits: opts.maxSubmits ?? 4 })],
    noContextFiles: true,
    systemPromptOverride: () => systemPrompt,
    appendSystemPromptOverride: () => [],
  });
  await loader.reload();
  const { session } = await createAgentSession({
    cwd: "/tmp", agentDir, model, thinkingLevel: "off", modelRuntime, resourceLoader: loader,
    tools: ["search_vault", "facts_about", "read_wiki_path", "backlinks", "submit_briefing"],
    sessionManager: SessionManager.inMemory("/tmp"),
    // cacheWarming defaults to "idle" in Pi, which sends extra requests of its own. Never here: one request per step, ours.
    settingsManager: SettingsManager.inMemory({ cacheWarming: "off", compaction: { enabled: false }, retry: { enabled: true, maxRetries: 1 } }),
  });
  // Debug only (HIVE_DEBUG_DIR; off by default): keep the exact requests the briefer sent and what it answered.
  const tap = createInferenceTap(opts.debugDir ?? process.env.HIVE_DEBUG_DIR, `briefer:${modelId}`);
  const prevPayload = session.agent.onPayload;
  session.agent.onPayload = async (payload, m) => { const final = (await prevPayload?.(payload, m)) ?? payload; tap.request(final, m); return final; };
  let lastRejection = null;
  const rejections = [];                                       // every rejected submission, for diagnosis (validator messages only: no content beyond a short excerpt)
  session.subscribe((e) => {
    if (e.type === "message_end" && e.message?.role === "assistant") tap.response(e.message);
    if (e.type === "tool_execution_end" && e.toolName === "submit_briefing" && e.isError) { lastRejection = JSON.stringify(e.result ?? "").slice(0, 600); rejections.push(String(e.result?.content?.[0]?.text ?? lastRejection).slice(0, 700)); }
  });
  try {
    await session.prompt(buildUserMessage(request));
  } finally {
    session.dispose();
    fs.rmSync(agentDir, { recursive: true, force: true });
  }
  // metadata only: never log content (see vault-conventions section 10)
  const meta = { ok: !!state.accepted, toolCalls: state.toolCalls, submits: state.submits, ms: Date.now() - started, model: modelId, search: searcher.stats };
  if (!state.accepted) return { ...meta, error: "no accepted briefing", lastRejection, rejections };
  return { ...meta, structured: state.accepted, markdown: renderBriefing(state.accepted) };
}
