// Shared Pi SDK session setup: model via PrefixRouter, neutral cwd, no discovery, explicit tools.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";

export async function openSession({ tools, factory, systemPrompt, model, routerUrl, thinkingLevel = "off", images = false }) {
  const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-agent-"));
  fs.writeFileSync(path.join(agentDir, "models.json"), JSON.stringify({
    providers: { router: { baseUrl: routerUrl, api: "anthropic-messages", apiKey: "unused-router-holds-the-credential", models: [{ id: model, ...(images ? { input: ["text", "image"] } : {}) }] } },
  }));
  const modelRuntime = await ModelRuntime.create({ authPath: path.join(agentDir, "auth.json"), modelsPath: path.join(agentDir, "models.json") });
  await modelRuntime.setRuntimeApiKey("router", "unused");
  const m = modelRuntime.getModel("router", model);
  if (!m) throw new Error(`model ${model} not configured`);
  const loader = new DefaultResourceLoader({
    cwd: "/tmp", agentDir, extensionFactories: [factory], noContextFiles: true,
    systemPromptOverride: () => systemPrompt, appendSystemPromptOverride: () => [],
  });
  await loader.reload();
  const { session } = await createAgentSession({
    cwd: "/tmp", agentDir, model: m, thinkingLevel, modelRuntime, resourceLoader: loader, tools,
    sessionManager: SessionManager.inMemory("/tmp"),
    settingsManager: SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: true, maxRetries: 1 } }),
  });
  return { session, dispose() { session.dispose(); fs.rmSync(agentDir, { recursive: true, force: true }); } };
}
