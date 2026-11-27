/**
 * @gramatr/opencode-plugin — grāmatr lifecycle plugin for OpenCode
 *
 * DESIGN: Connector model — no execSync, no local gramatr-hook binary.
 *
 * This plugin uses the plugin context's `client` object to call grāmatr MCP
 * tools directly on the already-connected remote MCP server
 * (https://api.gramatr.com/mcp, declared in the opencode.json `mcp` block).
 *
 * Hook surface: `@opencode-ai/plugin@1.15.10` is a real, published package
 * (installed at node_modules/.pnpm/@opencode-ai+plugin@1.15.10) — this is
 * NOT a hand-rolled type stub. Its `Hooks` interface has no top-level
 * `session.created`, `message.updated`, `session.idle`, or `session.compacted`
 * keys. Those lifecycle moments exist only as members of the `Event` union
 * (imported from `@opencode-ai/sdk`) dispatched through the generic `event`
 * hook. See gramatr/gramatr#7567 for the full verification.
 *
 *   - event (session.created)     → calls load_handoff via client.session.prompt
 *                                    injection (guidance text prepended as a
 *                                    noReply system message so the model sees
 *                                    it on the first turn).
 *   - chat.message                → calls route_request via client.session.prompt
 *                                    injection (returned intelligence contract
 *                                    prepended as noReply). `chat.message` is the
 *                                    real "a new message was received" hook —
 *                                    it is NOT the `message.updated` Event (which
 *                                    also fires for assistant streaming deltas).
 *   - tool.execute.before         → four local PreToolUse-equivalent gates, all
 *                                    real local enforcement (#7559, epic #7565):
 *                                      1. git-gate — blocks bash/shell tool calls
 *                                         that match the full gramatr git-gate
 *                                         pattern set (git reset --hard, git push
 *                                         to main/master, git tag creation
 *                                         without a fresh build). See ./git-gate.ts.
 *                                      2. input-validator (MCP) — hard-blocks a
 *                                         grāmatr MCP tool call missing a required
 *                                         field. See ./input-validator.ts.
 *                                      3. input-validator (contract) — stderr-only
 *                                         advisory (never blocks — this hook has
 *                                         no allow-with-warning return channel) on
 *                                         a Write/Edit to this monorepo's own
 *                                         packages/*\/src/*.ts that hardcodes a
 *                                         classifier enum. See ./input-validator.ts.
 *                                      4. project-write-guard — hard-blocks a
 *                                         Write/Edit targeting a different
 *                                         grāmatr project than this session's own
 *                                         root (degraded from the source's "ask"
 *                                         to "deny" — this hook has no ask
 *                                         primitive). See ./project-write-guard.ts.
 *                                    memory-gate has NO port: it denies writes to
 *                                    Claude Code's own native auto-memory files
 *                                    (`~/.claude/projects/*\/memory/*.md`), a
 *                                    system-prompt-driven feature OpenCode doesn't
 *                                    have (no OpenCode system prompt instructs the
 *                                    model to maintain such files, and nothing in
 *                                    `@opencode-ai/plugin`/`@opencode-ai/sdk`
 *                                    references that path shape) — porting it
 *                                    would be a check that can never fire.
 *                                    The real hook signature passes the tool's
 *                                    args via `output.args`, not `input.args`.
 *   - event (session.idle)       → calls record_turn_response / record_turn_feedback /
 *                                    classification_feedback / save_reflection / save
 *                                    via the same prompt-injection path. record_turn_response
 *                                    (#7572) is the RESPONSE-side counterpart to the
 *                                    `chat.message` → route_request call above: route_request
 *                                    auto-persists the verbatim PROMPT server-side on every
 *                                    call (packages/mcp-server/src/pipeline/post-response.ts,
 *                                    `persistServerTurn`) regardless of client, but the turn
 *                                    row's response side stays empty unless something
 *                                    explicitly attaches it. session.idle is the chosen
 *                                    attach point — see the detailed rationale in the
 *                                    session.idle case body below.
 *   - event (session.compacted)  → POST-compaction: calls session_bootstrap to
 *                                    reinitialize, and `restore` to reload the
 *                                    seal persisted just before compaction if
 *                                    continuity looks incomplete.
 *   - experimental.session.compacting → PRE-compaction (fires "before session
 *                                    compaction starts" per the real Hooks
 *                                    interface doc comment — this is OpenCode's
 *                                    actual PreCompact-equivalent point, NOT
 *                                    session.compacted, which fires after the
 *                                    transcript is already discarded): (1)
 *                                    appends a continuity block to
 *                                    `output.context` so the compaction summary
 *                                    itself retains session state; (2) injects
 *                                    guidance asking the model to call `save`
 *                                    NOW, mirroring precompact-seal.ts's real
 *                                    effect (flush the turn buffer + POST an
 *                                    authenticated REST seal to
 *                                    /api/v1/auto-save-handoff) before the
 *                                    transcript is discarded.
 *
 * Both session.idle and experimental.session.compacting/session.compacted are
 * real `Event`/`Hooks` members — session.idle and session.compacted dispatch
 * through the generic `event` hook; experimental.session.compacting is its
 * own top-level hook key.
 *
 * `@opencode-ai/plugin` does not yet expose a typed MCP tool-call API
 * (`client.callTool` / `client.mcp.call` is not part of the current public
 * surface — tracked separately in #6846). As a result the grāmatr tool calls
 * above are all done via prompt injection (the model calls the MCP tools
 * itself on its next turn) rather than the plugin invoking them directly.
 * When `@opencode-ai/plugin` adds a typed tool-call API, this connector should
 * be updated to call route_request, session_bootstrap, load_handoff,
 * save_handoff, classification_feedback, and save_reflection as direct tool
 * invocations rather than prompt injections — eliminating the noReply overhead.
 *
 * Source-of-truth manifest: contracts/mcp/opencode-plugin-manifest.yaml
 */
import type { Plugin } from '@opencode-ai/plugin';
/**
 * GramatrPlugin — grāmatr lifecycle plugin for OpenCode.
 *
 * Uses the CONNECTOR model: all grāmatr hooks are invoked via the remote MCP
 * server already connected to OpenCode (declared in opencode.json), not via
 * a local binary. The plugin injects grāmatr guidance as noReply messages
 * into the active session, which the model receives before it formulates its
 * next response.
 *
 * Install: add "@gramatr/opencode-plugin" to the opencode.json `plugin` array.
 * Also add the MCP remote connector to opencode.json `mcp`:
 *   { "gramatr": { "type": "remote", "url": "https://api.gramatr.com/mcp", "enabled": true } }
 */
export declare const GramatrPlugin: Plugin;
//# sourceMappingURL=index.d.ts.map