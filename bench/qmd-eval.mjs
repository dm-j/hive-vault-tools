// Compare qmd search modes on a known-answer set. Run inside a container with a warm `qmd mcp --http` (localhost:8181):
//   docker cp bench/qmd-eval.mjs <container>:/tmp/q.mjs && docker exec <container> node /tmp/q.mjs
// The cases below target the Pi docs corpus (collection "pidocs"); replace them with questions about your own notes.
// Each case: natural-language form (for vectors), keyword form (what an LLM would write for BM25), accepted answer files.
const CASES = [
  // exact-term style
  ["where is registerTool documented", "registerTool", ["extensions.md"]],
  ["flag to disable the built-in tools", "--no-builtin-tools", ["cli.md"]],
  ["what is DefaultResourceLoader", "DefaultResourceLoader", ["sdk.md", "extensions.md"]],
  ["how does compaction work", "compaction", ["compaction.md"]],
  // paraphrase style (no shared vocabulary with the answer)
  ["how do I stop the model running arbitrary shell commands", "shell commands sandbox untrusted", ["security.md", "containerization.md"]],
  ["run the agent inside a docker container to isolate it", "docker container isolation", ["containerization.md"]],
  ["change the colors of the interface", "colors interface theme", ["themes.md"]],
  ["use Pi from a Python script by talking over stdin and stdout", "python script stdin stdout subprocess", ["rpc.md", "json.md", "cli-integration.md"]],
  ["load a local model on my own GPU server", "local model GPU server", ["llama-cpp.md", "models.md", "nvidia-rtx-llama-cpp.md"]],
  ["make the conversation history shorter when it gets too long", "conversation history shorter long", ["compaction.md"]],
  ["sign in with my Anthropic subscription", "sign in subscription login", ["providers.md", "quickstart.md"]],
  ["keyboard shortcuts to switch between models", "keyboard shortcuts switch models", ["keybindings.md", "usage.md", "tui.md"]],
  ["share my extensions with a team", "share extensions team", ["packages.md"]],
  ["how do I run this on an Android phone", "android phone", ["termux.md"]],
  ["save and resume earlier conversations", "save resume conversations", ["sessions.md", "session-format.md"]],
  ["run javascript that calls several tools in parallel", "javascript tools parallel script", ["codemode.md"]],
  ["connect external tool servers", "external tool servers", ["mcp.md"]],
  ["reusable prompts with variables", "reusable prompts variables templates", ["prompt-templates.md"]],
];
const post = async (searches, limit = 5) => {
  const r = await fetch("http://localhost:8181/query", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ searches, limit, rerank: false, collections: ["pidocs"] }) });
  const j = await r.json();
  return (j.results ?? j).map((x) => decodeURIComponent(x.file).split("/").pop().replace(/\?.*$/, ""));
};
const modes = {
  "BM25 only (keywords)": (nl, kw) => [{ type: "lex", query: kw }],
  "BM25 only (natural question)": (nl, kw) => [{ type: "lex", query: nl }],
  "vectors only": (nl, kw) => [{ type: "vec", query: nl }],
  "fused: BM25(keywords) + vectors": (nl, kw) => [{ type: "lex", query: kw }, { type: "vec", query: nl }],
  "fused: one BM25 per keyword + vectors": (nl, kw) => [...kw.split(/\s+/).filter((w) => w.length > 2).map((w) => ({ type: "lex", query: w })), { type: "vec", query: nl }],
  "BM25 only: one per keyword (fused)": (nl, kw) => kw.split(/\s+/).filter((w) => w.length > 2).map((w) => ({ type: "lex", query: w })),
};
await post([{ type: "vec", query: "warm up" }]); // first vector query warms the embed context
const score = {}; const misses = {};
for (const [name, mk] of Object.entries(modes)) { score[name] = { h1: 0, h3: 0, h5: 0, mrr: 0 }; misses[name] = []; }
const t0 = performance.now();
for (const [nl, kw, ok] of CASES) {
  for (const [name, mk] of Object.entries(modes)) {
    const files = await post(mk(nl, kw));
    const uniq = [...new Set(files)];
    const rank = uniq.findIndex((f) => ok.includes(f)) + 1;
    const s = score[name];
    if (rank === 1) s.h1++; if (rank >= 1 && rank <= 3) s.h3++; if (rank >= 1 && rank <= 5) s.h5++; if (rank >= 1) s.mrr += 1 / rank;
    if (rank !== 1) misses[name].push(`${rank || "miss"}: "${nl.slice(0, 48)}" -> ${uniq.slice(0, 3).join(", ")}`);
  }
}
const n = CASES.length;
console.log(`queries: ${n}; total time ${Math.round(performance.now() - t0)} ms for ${n * Object.keys(modes).length} searches`);
for (const [name, s] of Object.entries(score)) console.log(`${name.padEnd(34)} hit@1 ${s.h1}/${n}  hit@3 ${s.h3}/${n}  hit@5 ${s.h5}/${n}  MRR ${(s.mrr / n).toFixed(2)}`);
console.log("\nnot ranked first:"); for (const [name, m] of Object.entries(misses)) { console.log(`  ${name}`); for (const x of m) console.log("    " + x); }
