# NanoClaw hook inventory (2026-11-18)

What each planned feature can attach to in upstream `nanocoai/nanoclaw` `main` (341b9927, 2026-11-18), and what would
still need a patch. Method: `git grep` of upstream for each seam, then a full read of `wake-context.ts`, the post-delivery
hook, and the tool-registration code. Seams marked (grep) were located but not read end to end; verify before building.
Reference implementation of everything: `dm-j/lumen-nanoclaw` (see docs/nanoclaw-integration.md).

Upstream has none of: `assign_task`, `report_completion`, `noReply`, `parent_session_id`, a closing state, projected
sessions, vault transcript export, host shims or MCP shims. All of it is new here.

## Seams upstream already offers

| Seam | Where | Use for |
|---|---|---|
| `registerDeliveryAction(action, handler, guardSpec)` | `src/delivery.ts` | host side of shim calls; guarded or explicitly `unguarded(<reason>)` |
| `registerTools([...])`, `extendTool()` | `container/agent-runner/src/mcp-tools/server.ts` | container side: shim tools, `assign_task`, `report_completion`, `acknowledge_completion` |
| `registerPostDeliveryHook(hook)` | `src/delivery.ts` | observe delivered user-facing messages. NOT fired for system, agent-to-agent or task_log rows |
| `registerSessionCreatedHook(hook)` | `src/router.ts` | per-session setup |
| `registerWakeContext(name, provider)` | `src/wake-context.ts` | attach context blocks to a waking message. 1.5 s budget; late blocks ride with the next message |
| `registerResource` + guard seam | `src/cli/crud.ts`, `src/guard/` | `ncl shims`, grants, `ncl vault-transcript` |
| Module barrel + self-registration | `src/modules/index.ts`, `mcp-tools/index.ts` | additive modules, one import line each |
| `MODULE-HOOK:<name>` markers | poll-loop, host-sweep, reconcile-session | existing, named insertion points |
| Provider seam (`AgentProvider`, runtime contract, skill payloads) | `container/agent-runner/src/providers/` | a Pi provider |
| Composed CLAUDE.md fragments (grep) | `src/claude-md-compose.ts` | the generated "Available agents" table |

## Feature by feature

| Feature | Attaches to | Gaps (core edits) |
|---|---|---|
| **Shims, host side** | `registerDeliveryAction('host_shim_exec', ...)`; registry and pool as a module | none |
| **Shims, container side** | `registerTools` reading a manifest at import time | none, given the manifest file exists |
| **Shim manifest** | needs a host step before spawn that runs each shim's `--help` and writes the manifest | **GAP 1: no spawn-time hook.** One `MODULE-HOOK` in `container-runner.ts` `spawnContainer`. Generic ("contribute files before spawn"), a good upstream PR. Fallback: the container requests the manifest from the host through a delivery action at startup |
| **Grants and ceiling** | `registerResource` + guard | none |
| **Transcripts** | outbound hook misses a2a; there is no inbound hook (cross-session-context is called directly from router and delivery) | **Sidecar** reading each session's `inbound.db` and `outbound.db` covers everything with no patch. Risk: upstream is abstracting session storage (mailbox seam, central DB async migration), so the sidecar must read through a stable interface or be pinned per release. Alternative: **GAP 2**, a post-route hook covering agent traffic |
| **Delegation sessions, `assign_task`** | tools via `registerTools` | **GAP 3: agent-to-agent routing is closed.** Needs a target-session override (new session per task), a pre-route filter (drop on `noReply` reply or closed session) and a post-route step (closing). About three small hooks in `src/modules/agent-to-agent/agent-route.ts`, proposed upstream as a route-filter seam |
| **Session states and ledger** | status column exists (`active`, one `closed` write in reconcile-session) | new migration (parent_session_id, closing deadline, ledger table), module-owned; sweep for deadlines via a new `MODULE-HOOK` in host-sweep or a timer in the module |
| **Pi provider** | provider seam | none; it also removes the Claude-specific needs below |
| **Projected sessions** | `registerWakeContext` fits the briefing but not the timing | **GAP 4: budget mismatch.** The briefer takes 20 to 90 s, wake context allows 1.5 s and then delivers late, so the briefing would trail by a turn. And the anchored N to 2N tail needs control of the prompt prefix, which append-only context rows do not give. For a **Pi provider this is not a core patch**: Pi builds its context fresh each wake, so the provider assembles system prompt, briefing, tail and message, and sets the cache key header on its own requests. For the Claude provider it needs a "hold the wake for context, with a deadline" mode and a no-resume option |
| **Cache probe** | PrefixRouter `/cache-status` | none; provider-side |

## Status of the port (branch `hive` of hive-nanoclaw, from upstream main 341b9927)

Shims and grants are ported (not yet committed or released at the time of writing). Findings that differ from the inventory above:
- `registerMigration` already exists as a public module seam, so the grants table needs no core edit; grants live in the central DB, which also gives `ncl shims` approval-gated grant and revoke for free.
- Shim calls do **not** use the `ncl` bridge: with `cli_scope: disabled` the host rejects every `cli_request`, which would stop a locked-down task agent using its own granted tools. A dedicated `shim_exec` delivery action answers with a system message the container finds with the existing request-id lookup. No mailbox change.
- GAP 1 is closed by `src/spawn-prepare.ts` (one new file, one line in `spawnContainer`). One import line in the container's tool barrel. These are the only core edits.
- Documented in the fork at `docs/shims.md`.

## Port status: Pi, briefing and projected sessions (2026-11-18)

Core edits made for projected sessions (all additive, none changes behaviour when unused):
- `poll-loop.ts`: two lines. `messages: keep` on the initial `query()` input and `query.noteMessages?.(keep)` before a follow-up `push()`.
- `providers/types.ts`: optional `QueryInput.messages` and `AgentQuery.noteMessages` (the structured rows behind a prompt).
- `db/messages-out.ts`: `onMessageOut(observer)`, called after a row is queued; an observer that throws is ignored.
- `mcp-tools/server.ts`: `listRegisteredTools()` so a provider can run the registered tools in-process.
Everything else is new files: providers/pi.ts (+ contract, debug tap), projected/*, host modules `briefing` and `projected`, host provider config.

## Real size of the patch series

Four generic hooks, each small and arguably upstreamable: (1) spawn-time file contribution, (2) post-route observation or a
sidecar instead, (3) agent-to-agent route filter and session override, (4) a hold-the-wake context mode (only if projected
sessions must run on the Claude provider). Everything else is additive modules, one provider payload, and one sidecar.
Compare the old fork: about 40 modified upstream files.

## Decisions this suggests

1. Run projected conversational agents on Pi first, so GAP 4 never reaches core.
2. Build transcripts as a sidecar pinned to a release, unless the storage seam proves unstable.
3. Port shims and grants first: no core edits except GAP 1, and the fallback avoids even that.
4. Offer GAP 1 and GAP 3 upstream as generic seams.
