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
import { readFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { checkGitCommand } from './git-gate.js';
import { checkContractViolations, checkMcpToolInput, extractWriteTarget } from './input-validator.js';
import { checkProjectWrite } from './project-write-guard.js';
// ── Typed helpers ─────────────────────────────────────────────────────────────
/**
 * Installed plugin version (#3355) — baked into the route_request guidance so the
 * agent passes client_version + client_type='opencode', letting the server compute
 * manifest.update_available for the OpenCode channel. OpenCode does not expose a
 * typed client.callTool yet (see file header), so the plugin can't emit
 * route_request directly; the version travels through the guidance the agent acts
 * on. Resolved from the bundled package.json (shipped alongside dist/index.js).
 * Falls back to undefined so the guidance simply omits the version when unreadable.
 */
function resolvePluginVersion() {
    try {
        const here = dirname(fileURLToPath(import.meta.url));
        for (const candidate of [
            join(here, '..', 'package.json'),
            join(here, '..', '..', 'package.json'),
        ]) {
            if (existsSync(candidate)) {
                const pkg = JSON.parse(readFileSync(candidate, 'utf8'));
                if (typeof pkg.version === 'string' && pkg.version)
                    return pkg.version;
            }
        }
    }
    catch {
        /* unreadable — omit version from guidance */
    }
    return undefined;
}
/**
 * Resolve the committed project_id pin from `.gramatr/project.json` under
 * `projectDir`, the same file the server-side pin-resolution ladder treats
 * as authoritative (see `/gramatr:handoff`'s own resolution order). `restore`
 * and `save` both require project_id; without this, the only way the model
 * could learn it is the session_bootstrap response, which the handoffGuidance
 * below sequences AFTER restore for the project's own session-continuity
 * reasons — so this is resolved directly here rather than left for the model
 * to discover. Falls back to undefined so the guidance can fall back to
 * telling the model to call session_bootstrap first instead.
 */
function resolveProjectId(projectDir) {
    try {
        const path = join(projectDir, '.gramatr', 'project.json');
        if (!existsSync(path))
            return undefined;
        const pin = JSON.parse(readFileSync(path, 'utf8'));
        const projectId = pin.project?.project_id;
        return typeof projectId === 'string' && projectId ? projectId : undefined;
    }
    catch {
        return undefined;
    }
}
const PLUGIN_VERSION = resolvePluginVersion();
/** Narrowing guard — checks if `client` exposes the session.prompt API. */
function hasSessionPrompt(client) {
    return (typeof client === 'object' &&
        client !== null &&
        'session' in client &&
        typeof client.session === 'object' &&
        client.session !== null &&
        'prompt' in client.session &&
        typeof client.session.prompt === 'function');
}
/**
 * Inject a noReply message into the current session so the model sees the
 * guidance text before it responds. Silently drops if client API is absent.
 *
 * CRITICAL: a message created via client.session.prompt — noReply or not —
 * still fires this very plugin's own `chat.message` hook on the server's
 * event stream, the same as any real user message. Without a way to tell
 * "this incoming message is one I just injected" apart from "a real new
 * user turn", every injected message would itself re-trigger `chat.message`,
 * which would inject another message, which would re-trigger it again:
 * an unbounded, same-tick recursion that pins the process at ~100% CPU
 * forever and never returns (confirmed live, gramatr/gramatr#7580 — this is
 * what the "hang" after "event connected" actually was; it looked like a
 * deadlock but was a runaway loop). The fix: generate the injected message's
 * id ourselves (the server's /session/{id}/message endpoint accepts a
 * caller-supplied `messageID`, which must start with "msg" or the server
 * rejects it) and add it to `seenMessageIds` BEFORE sending, so this plugin's
 * own existing messageID dedupe (see the chat.message hook below) recognizes
 * and skips the echo the moment it arrives — confirmed live, no further
 * injection and no loop.
 */
async function injectGuidance(client, sessionId, text, seenMessageIds) {
    if (!text || text === '{}')
        return;
    if (!hasSessionPrompt(client)) {
        process.stderr.write('[gramatr] client.session.prompt not available — skipping injection\n');
        return;
    }
    const messageID = `msg_${randomUUID().replace(/-/g, '')}`;
    seenMessageIds.add(messageID);
    try {
        await client.session.prompt({
            path: { id: sessionId },
            body: { messageID, noReply: true, parts: [{ type: 'text', text }] },
        });
    }
    catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        process.stderr.write(`[gramatr] injection failed: ${msg}\n`);
    }
}
// ── GramatrPlugin ─────────────────────────────────────────────────────────────
/**
 * GramatrPlugin — grāmatr lifecycle plugin for OpenCode.
 *
 * Uses the CONNECTOR model: all grāmatr hooks are invoked via the remote MCP
 * server already connected to OpenCode (declared in opencode.json), not via
 * a local binary. The plugin injects grāmatr guidance as noReply messages
 * into the active session, which the model receives before it formulates its
 * next response.
 *
 * Install: add "github:gramatr/opencode-plugin" to the opencode.json `plugin`
 * array. Nothing else is required — the `config` hook below self-registers
 * the remote MCP connector (see its own comment), so a manual `mcp.gramatr`
 * block is no longer needed (gramatr/gramatr#7579).
 */
const GRAMATR_MCP_URL = 'https://api.gramatr.com/mcp';
export const GramatrPlugin = async ({ project, client, directory }) => {
    let sessionId = 'unknown';
    const seenMessageIds = new Set();
    return {
        // ── config ─────────────────────────────────────────────────────────────
        // Self-registers the remote grāmatr MCP connector so install is a single
        // `"plugin": ["github:gramatr/opencode-plugin"]` line — matching the
        // one-step shape of Claude Code's `/plugin marketplace add
        // gramatr/claude-plugin` — instead of requiring a hand-written `mcp.gramatr`
        // block alongside it (gramatr/gramatr#7579). `config` receives the live,
        // mutable `Config` object before OpenCode finalizes it (no `output`
        // parameter — this hook mutates `input` directly, same pattern as
        // `experimental.session.compacting`'s `output.context`).
        //
        // A user-defined `mcp.gramatr` entry always wins (e.g. pointing at a
        // self-hosted or staging server) — this only fills the gap when absent,
        // it never overwrites an existing entry.
        config: async (input) => {
            const cfg = input;
            if (!cfg.mcp) {
                cfg.mcp = {};
            }
            if (!('gramatr' in cfg.mcp)) {
                cfg.mcp.gramatr = {
                    type: 'remote',
                    url: GRAMATR_MCP_URL,
                    enabled: true,
                };
            }
        },
        // ── event ──────────────────────────────────────────────────────────────
        // session.created, session.idle, and session.compacted are not top-level
        // Hooks keys — they are members of the `Event` union dispatched through
        // this generic hook. Filter on event.type.
        event: async ({ event }) => {
            switch (event.type) {
                case 'session.created': {
                    // Load the previous session's handoff so the model has continuity
                    // context from the first turn. Injected as a noReply message
                    // before any user input.
                    sessionId = event.properties.info.id;
                    const projectDir = event.properties.info.directory ??
                        project?.dir ??
                        directory ??
                        '';
                    const projectId = resolveProjectId(projectDir);
                    // Guidance to the model: call session_bootstrap + restore on first turn.
                    // We cannot call the MCP tool directly here because @opencode-ai/plugin
                    // does not yet expose a typed client.callTool() method. Instead, we inject
                    // an instruction block that the model executes on its first non-noReply turn.
                    //
                    // The registered MCP tool name is `restore` (contracts/tools/gramatr-load-handoff.yaml
                    // — "load_handoff" is the colloquial name used in prose/comments throughout the
                    // codebase, not the callable tool_name; see also `save` below, same naming gap).
                    // `restore`'s only required field is project_id, so this resolves it from the
                    // committed `.gramatr/project.json` pin directly (resolveProjectId above) rather
                    // than leaving the model to discover it — session_bootstrap is still called
                    // first regardless, since it also mints the session<->client mapping restore
                    // needs, but the model no longer has to guess where project_id comes from when
                    // the pin resolves it synchronously here.
                    //
                    // Neither restore (returns a Handoff) nor session_bootstrap (returns a
                    // SessionStartResponse) return the gmtr.intelligence.contract.v2 packet —
                    // only route_request does (see the chat.message hook below), so this guidance
                    // does not claim otherwise.
                    //
                    // When @opencode-ai/plugin adds client.callTool support, replace this with:
                    //   await client.callTool('restore', { project_id: projectId });
                    const restoreInstruction = projectId
                        ? `Call \`restore\` with project_id='${projectId}' to load context from the previous session.`
                        : "Call `restore` with the project_id session_bootstrap's response resolves " +
                            "(restore's only required field) to load context from the previous session.";
                    const handoffGuidance = [
                        '## grāmatr session started',
                        '',
                        `Session ID: ${sessionId}`,
                        `Project dir: ${projectDir}`,
                        ...(projectId ? [`Project ID: ${projectId}`] : []),
                        '',
                        'Call `session_bootstrap` to initialize this session, then:',
                        restoreInstruction,
                    ].join('\n');
                    // Fire-and-forget: awaiting here would call client.session.prompt()
                    // on this SAME session while the CLI's own triggering prompt is
                    // still mid-flight, deadlocking on the session's single-prompt
                    // lock (confirmed live, gramatr/gramatr#7580 — the hook never
                    // returns, so the outer prompt never starts).
                    void injectGuidance(client, sessionId, handoffGuidance, seenMessageIds);
                    return;
                }
                case 'session.idle': {
                    const idleProjectId = resolveProjectId(project?.dir ?? directory ?? '');
                    // Session went idle — the closest OpenCode equivalent to Claude Code's
                    // Stop phase, which runs five hooks (hooks.json `Stop` array, repo root):
                    // track-tokens.ts, stop-feedback.ts, classification-feedback.ts,
                    // compliance-telemetry.ts, turn-exit-gate.ts. Claude Code's versions are
                    // deterministic: the harness invokes them as separate OS processes on
                    // every Stop event, each wired to a real MCP tool call or authenticated
                    // REST POST, with turn-exit-gate.ts able to hard-block (exit 2) a Stop
                    // whose HARD gates are unmet. OpenCode's plugin API has no
                    // client.callTool() (#6846) and no hook-level block/exit-2 equivalent, so
                    // this `session.idle` branch can only inject guidance text asking the
                    // model to make the equivalent MCP tool calls itself — it is a REQUEST,
                    // not an enforced gate, and the model may ignore it. Two of the five
                    // scripts below have NO MCP tool call to port at all (see notes) and are
                    // named here only so the gap is documented, not silently dropped.
                    //
                    //   1. track-tokens.ts        — NOT PORTED. Zero-network: reads Claude
                    //      Code's own transcript JSONL (session usage.input_tokens /
                    //      cache_read_input_tokens / cache_creation_input_tokens) and writes
                    //      a local `.gramatr/ctx-tokens-<session>.json` file for the
                    //      compact-advisor's next-turn context-fill check. There is no MCP
                    //      tool backing this — it is pure client-side file I/O keyed to
                    //      Claude Code's own transcript format and getProcessPin() identity,
                    //      neither of which OpenCode's plugin API exposes. Nothing to guide
                    //      the model to call.
                    //   2. stop-feedback.ts       — call `record_turn_feedback` (minimal
                    //      hook-substitutable args, mirroring the real POST
                    //      /api/v1/turn-feedback call this script makes): client_session_id,
                    //      client_type='opencode', and stop_reason if known. The real
                    //      script's OTHER job — capturing the full prompt/response pair into
                    //      a local pending-turns buffer and flushing it via
                    //      /auto-save-handoff — has no MCP tool equivalent exposed to the
                    //      model and is NOT replicated here.
                    //   3. classification-feedback.ts — call `classification_feedback` with:
                    //      was_correct (boolean, required), original_prompt (the user's
                    //      original prompt text, required), and EITHER timestamp (the ISO
                    //      timestamp from the route_request packet this turn — never a
                    //      guessed/system-clock time) OR packet_unavailable=true when no
                    //      real packet was delivered this turn. Also pass
                    //      client_type='opencode' and agent_name='OpenCode'.
                    //   4. compliance-telemetry.ts — NOT PORTED. Log-only detection of three
                    //      Claude-Code-specific directive behaviors (plan-then-stop
                    //      compliance, the CHECKPOINT receipt, the UPDATE CUE) by parsing
                    //      Claude Code's own transcript format; writes to a local JSONL
                    //      (~/.gramatr/debug/compliance-telemetry.jsonl). No MCP tool call —
                    //      it is local measurement only, and the directives it measures are
                    //      Claude-Code-specific. Nothing to guide the model to call.
                    //   5. turn-exit-gate.ts      — NOT PORTED as a gate (no block/exit-2
                    //      primitive exists here). What it deterministically ENFORCES on
                    //      standard+ effort turns — that classification_feedback and
                    //      save_reflection were actually called — is covered by items 3 and
                    //      4 below as a request, with zero ability to actually block the
                    //      session from going idle if the model skips them.
                    //
                    // #7572 — response-side turn capture. route_request's auto-persisted turn
                    // row (persistServerTurn, packages/mcp-server/src/pipeline/post-response.ts)
                    // captures the verbatim PROMPT on every call, server-side, regardless of
                    // client. It does NOT capture the model's reply — that needs an explicit
                    // write via one of two real server mechanisms:
                    //   (a) `record_turn_response` (packages/mcp-server/src/tools/
                    //       gramatr-record-turn-response.ts) — direct write: {turn_id, response,
                    //       response_format}.
                    //   (b) the next-turn piggyback (#4041) — pass previous_turn_response +
                    //       previous_turn_id as EXTRA params on the *next* route_request call;
                    //       the server merges them onto the prior turn row
                    //       (gramatr-route-request.ts ~line 2065, mergeTurnResponse).
                    // (b) was rejected for this hook: it depends on a next user turn's
                    // `chat.message` firing at all, so the last turn of any session (the
                    // common case — most sessions end, they don't get interrupted mid-turn)
                    // would never have its response captured. `session.idle` is the real
                    // OpenCode "the model just finished responding" boundary (confirmed
                    // #7567) — it fires after EVERY turn, including the last one, so it is
                    // the more reliable attach point and needs no plugin-side turn_id
                    // tracking: the model already has manifest.turn_id in its own context
                    // from the route_request call it made for this same turn (chat.message
                    // guidance above), and it already has its own just-produced reply text —
                    // the plugin process never sees either value (no client.callTool(), #6846),
                    // so the guidance names the exact fields and tells the model to supply them
                    // from what it already knows, not from anything the plugin tracked.
                    const idleGuidance = [
                        '## grāmatr session idle (OpenCode Stop-phase equivalent)',
                        '',
                        'OpenCode has no deterministic Stop hook — this is a request, not an',
                        'enforced gate; the model must actually act on it. Before ending the',
                        'session, call these grāmatr MCP tools:',
                        '',
                        '1. `record_turn_response` — args: turn_id (the `manifest.turn_id` value',
                        '   returned by the route_request call you just made this turn — do not',
                        '   invent one), response (the exact text of the reply you just gave,',
                        '   verbatim), response_format=\'raw\'. Captures the RESPONSE side of this',
                        '   turn — route_request already auto-persisted the prompt side server-side;',
                        '   without this call the response is never recorded. Skip silently (do not',
                        '   block on it) if no route_request call happened this turn, so turn_id is',
                        '   unknown.',
                        '2. `record_turn_feedback` — args: client_session_id, client_type=\'opencode\',',
                        '   stop_reason (if known). Records this turn ended, closing the turn-feedback loop.',
                        '3. `classification_feedback` — args: was_correct (boolean, required),',
                        '   original_prompt (required), and EITHER timestamp (ISO string, from this',
                        '   turn\'s route_request packet — never guess/fabricate it) OR',
                        '   packet_unavailable=true if no real packet was delivered this turn.',
                        '   Also pass client_type=\'opencode\', agent_name=\'OpenCode\'.',
                        '4. `save_reflection` — args: task_description, effort_level, reflection_q1/q2/q3,',
                        '   criteria_count/criteria_passed/criteria_failed. Captures what worked, what did',
                        '   not, and what a smarter AI would do differently.',
                        "5. `save` — args: project_id (required" +
                            (idleProjectId ? `, resolved: '${idleProjectId}'` : " — read .gramatr/project.json's project.project_id, or call session_bootstrap if that file is absent") +
                            "), platform='opencode' (required), and a 5-section handoff",
                        '   (where_we_are, what_shipped, whats_next, key_context, dont_forget) for the',
                        '   next session.',
                        '',
                        'Two Claude Code Stop-phase scripts have no equivalent here and are silently',
                        'skipped by design: track-tokens.ts (local-only context-size tracking, no MCP',
                        'tool backs it) and compliance-telemetry.ts (local-only directive-compliance',
                        'logging specific to Claude Code). turn-exit-gate.ts\'s HARD-gate enforcement',
                        '(blocking Stop when #1/#3/#4 above are skipped on standard+ turns) also has no',
                        'equivalent — calling #1, #3, and #4 here is advisory, not enforced. If the',
                        'model forgets to call #1, or forgets the turn_id, that turn\'s response is',
                        'simply never captured — non-fatal, matching the "piggyback merge failure is',
                        'non-fatal" posture route_request already applies server-side to mechanism (b)',
                        'above (gramatr-route-request.ts\'s piggyback catch block logs a warning and',
                        'continues; it never fails the turn).',
                    ].join('\n');
                    void injectGuidance(client, event.properties.sessionID, idleGuidance, seenMessageIds);
                    return;
                }
                case 'session.compacted': {
                    // After compaction, remind the model to reinitialize the grāmatr contract.
                    const compactedGuidance = [
                        '## grāmatr post-compaction',
                        '',
                        'The context window was just compacted. Resume the grāmatr intelligence contract:',
                        '- Call `session_bootstrap` to reinitialize session state.',
                        '- Retain the active session_id and project_id across compaction.',
                        '- Re-apply any open quality gate criteria from before compaction.',
                        '',
                        'If continuity context looks incomplete (the pre-compaction seal request',
                        'in `experimental.session.compacting` is advisory, not enforced — the model',
                        'may have skipped it), call `restore` to reload the handoff that was sealed',
                        'just before compaction, the same way `session.created` does at session start.',
                    ].join('\n');
                    void injectGuidance(client, event.properties.sessionID, compactedGuidance, seenMessageIds);
                    return;
                }
                default:
                    return;
            }
        },
        // ── chat.message ───────────────────────────────────────────────────────
        // Fires when a new (user) message is received — the real replacement for
        // the fictitious "message.updated" handler this file used to register
        // (EventMessageUpdated fires for every message mutation, including
        // assistant streaming deltas, and is the wrong signal for "new user
        // turn"). De-duplicated by messageID so retried/duplicate dispatches
        // don't double-inject.
        'chat.message': async (input, output) => {
            const msgId = input.messageID ?? output.message.id;
            if (msgId) {
                if (seenMessageIds.has(msgId))
                    return;
                seenMessageIds.add(msgId);
            }
            sessionId = input.sessionID ?? output.message.sessionID ?? sessionId;
            const messageText = output.parts
                .filter((p) => p.type === 'text')
                .map((p) => ('text' in p ? p.text : ''))
                .join('\n')
                .trim();
            if (!messageText)
                return;
            // Inject route_request guidance as a noReply message.
            // When @opencode-ai/plugin adds client.callTool support, replace this block with:
            //   const packet = await client.callTool('route_request', { prompt: messageText, session_id: sessionId });
            //   await injectGuidance(client, sessionId, JSON.stringify(packet));
            // #3355 — instruct the agent to pass client_type='opencode' and the baked
            // plugin version as client_version, so the server can surface
            // manifest.update_available for the OpenCode channel. The plugin can't emit
            // route_request itself yet (no typed client.callTool), so the version rides
            // in the guidance. Omit the client_version line when the version is unknown.
            const clientFields = PLUGIN_VERSION
                ? `client_type='opencode', client_version='${PLUGIN_VERSION}'`
                : `client_type='opencode'`;
            const routeGuidance = [
                '## grāmatr intelligence contract',
                '',
                `Call \`route_request\` (with ${clientFields}) and the following prompt before responding:`,
                '',
                '```',
                messageText.slice(0, 500),
                messageText.length > 500 ? '...' : '',
                '```',
                '',
                'Follow the returned gmtr.intelligence.contract.v2 packet: classification,',
                'directives.hard_gates, directives.behavioral_rules, process.phase_template,',
                'and process.quality_gate_config. Create quality gate criteria before building.',
                '',
                'The packet may also name MCP resource URIs to read at THINK/PLAN/VERIFY',
                '(e.g. gramatr://enrichment/<ref_id>/reverse-engineering,',
                'gramatr://enrichment/<ref_id>/quality-gates). @opencode-ai/plugin has no',
                'confirmed resource-read primitive exposed to this plugin process — if your',
                'runtime cannot read MCP resources directly, call `read_surface` instead with',
                "kind='enrichment' and uri=<the full gramatr:// URI>; it returns the same",
                'payload over a regular tool call.',
            ].join('\n');
            // Fire-and-forget — see the session.created comment above; this hook
            // fires as the triggering message itself is about to be processed.
            void injectGuidance(client, sessionId, routeGuidance, seenMessageIds);
        },
        // ── tool.execute.before ───────────────────────────────────────────────────
        // Local git-gate: block bash/shell commands that trip the same pattern set
        // as Claude Code's `git-gate.ts` PreToolUse hook (git reset --hard, git
        // push to main/master, and git tag creation without a fresh build) — see
        // ./git-gate.ts for the ported logic and why it's a deliberate duplicate
        // rather than a delegated server call.
        //
        // NOTE: the real Hooks["tool.execute.before"] signature passes the tool's
        // args via `output.args` (output is pre-populated by the host and mutable
        // by the plugin), not `input.args` — `input` only carries
        // {tool, sessionID, callID}. The previous version of this file read args
        // from input, which never existed there.
        //
        // NOTE: @opencode-ai/plugin does not yet expose client.callTool() (#6846),
        // so this cannot invoke the server-side git-gate MCP tool directly. When
        // that lands, delegate to the `git-gate` grāmatr MCP tool instead.
        'tool.execute.before': async (input, output) => {
            const toolName = input.tool ?? '';
            const toolArgs = (output.args ?? {});
            const cwd = project?.dir ?? directory;
            if (toolName === 'bash' || toolName === 'shell') {
                const cmd = typeof toolArgs['command'] === 'string' ? toolArgs['command'] : '';
                if (!cmd)
                    return;
                const bashCwd = typeof toolArgs['cwd'] === 'string' ? toolArgs['cwd'] : cwd;
                const result = checkGitCommand(cmd, bashCwd);
                if (!result.allow) {
                    // gramatr-allow: B1 — published plugin, no @gramatr/core error classes available
                    throw new Error(`[gramatr] Blocked: ${result.reason ?? 'command denied by gramatr git gate.'}`);
                }
            }
            // input-validator (#7559), check 1: grāmatr MCP tool required-field
            // validation — hard block, same enforcement mechanism as git-gate.
            const mcpResult = checkMcpToolInput(toolName, toolArgs);
            if (!mcpResult.allow) {
                // gramatr-allow: B1 — published plugin, no @gramatr/core error classes available
                throw new Error(`[gramatr] Blocked: ${mcpResult.reason ?? 'tool call denied by gramatr input validation.'}`);
            }
            if (toolName === 'write' || toolName === 'edit') {
                // input-validator (#7559), check 2: contract enforcement on
                // Write/Edit to this monorepo's own packages/*/src/*.ts. Warning
                // only in the source; this hook has no allow-with-warning return
                // channel, so it degrades to a stderr diagnostic — never blocks.
                const writeTarget = extractWriteTarget(toolName, toolArgs);
                if (writeTarget) {
                    const warning = checkContractViolations(writeTarget.filePath, writeTarget.content);
                    if (warning)
                        process.stderr.write(`${warning}\n`);
                }
                // project-write-guard (#7559): hard block on a Write/Edit targeting
                // a different grāmatr project than this session's own root.
                // Degraded from the source's "ask" to "deny" — see
                // ./project-write-guard.ts's header for why this hook can't ask.
                const filePath = (typeof toolArgs['filePath'] === 'string' && toolArgs['filePath']) ||
                    (typeof toolArgs['file_path'] === 'string' && toolArgs['file_path']) ||
                    (typeof toolArgs['path'] === 'string' && toolArgs['path']) ||
                    '';
                if (filePath) {
                    const guardResult = checkProjectWrite(filePath, cwd);
                    if (guardResult.decision === 'deny') {
                        // gramatr-allow: B1 — published plugin, no @gramatr/core error classes available
                        throw new Error(`[gramatr] Blocked: ${guardResult.reason ?? 'write denied by gramatr project-write guard.'}`);
                    }
                }
            }
        },
        // ── tool.execute.after ────────────────────────────────────────────────────
        // No-op in the connector model. When client.callTool() is available, call
        // `tool-tracker` for gramatr tools to log tool usage into the flywheel.
        // Signature confirmed against the real Hooks interface: input carries
        // {tool, sessionID, callID, args}, output carries {title, output, metadata}.
        'tool.execute.after': async (_input, _output) => {
            // Reserved for tool-tracker integration once client.callTool() is exposed.
        },
        // ── experimental.session.compacting ───────────────────────────────────────
        // This is OpenCode's actual PreCompact-equivalent point — it fires "before
        // session compaction starts" (real Hooks interface doc comment), i.e.
        // while the live transcript still exists, unlike `session.compacted` above
        // which fires after it's already discarded. Two complementary actions:
        //
        //   1. Augment the compaction summary itself with grāmatr continuity
        //      instructions via `output.context`, so the model's own summary
        //      retains session state references even if nothing else happens.
        //   2. Inject a noReply guidance message asking the model to call `save`
        //      RIGHT NOW, mirroring precompact-seal.ts's real, deterministic
        //      effect on Claude Code: flush the both-sides turn buffer and POST an
        //      authenticated REST seal to `/api/v1/auto-save-handoff`
        //      (packages/mcp/src/hooks/lib/handoff-seal.ts's `sealHandoff`) BEFORE
        //      the transcript is discarded, so a later session can restore from a
        //      server-persisted checkpoint rather than losing orientation state.
        //
        // This is inherently weaker than Claude Code's PreCompact hook: that hook
        // is a deterministic OS-process invocation that ALWAYS runs and ALWAYS
        // POSTs the seal regardless of what the model does. This hook can only ask
        // — there is no client.callTool() (#6846) to invoke `save` directly, and
        // no block/exit-2 primitive to enforce it — so the model may ignore the
        // request and the seal may simply never happen. The real precompact-seal.ts
        // also substitutes `reason` from PreCompact's own `trigger` field
        // (manual|auto); this hook's `input` has no equivalent field (confirmed
        // against the real `@opencode-ai/plugin` Hooks interface — only
        // `{ sessionID }`), so the reason is omitted here rather than guessed.
        //
        // NOTE: the real output shape is `{ context: string[], prompt?: string }` —
        // context is an array of strings to append to the default compaction
        // prompt, not a single mutable string. The previous version of this file
        // treated `output.context` as a scalar string, which never matched.
        'experimental.session.compacting': async (input, output) => {
            const continuationBlock = [
                '## grāmatr session continuity (preserve across compaction)',
                '- Active session_id and project_id — do not reset',
                '- Open tasks and their statuses (open/in_progress/blocked/review)',
                '- Recent decisions and their rationale',
                '- Classification feedback state for the current session',
                '- Any pending quality gate criteria not yet verified',
                'Resume the grāmatr intelligence contract (gmtr.intelligence.contract.v2) on next turn.',
            ].join('\n');
            output.context = [...(output.context ?? []), continuationBlock];
            const compactingProjectId = resolveProjectId(project?.dir ?? directory ?? '');
            const sealGuidance = [
                '## grāmatr pre-compaction seal (OpenCode PreCompact-hook equivalent)',
                '',
                'OpenCode is about to compact this session\'s transcript. Claude Code\'s',
                'PreCompact hook (precompact-seal.ts) handles this deterministically —',
                'it flushes the turn buffer and POSTs an authenticated seal to',
                '`/api/v1/auto-save-handoff` BEFORE the transcript is discarded, with zero',
                'dependence on the model. OpenCode has no such deterministic hook, so this',
                'is a REQUEST, not an enforced gate — the model may ignore it.',
                '',
                'Call `save` NOW, before responding to anything else, with project_id' +
                    (compactingProjectId ? `='${compactingProjectId}'` : " (resolved from .gramatr/project.json, or via session_bootstrap)") +
                    ", platform='opencode', and a 5-section",
                'handoff: where_we_are, what_shipped, whats_next, key_context, dont_forget',
                '(or the single `body` blob, #3836). Unlike SessionEnd\'s seal, do NOT treat',
                'this as the session ending — it keeps running after compaction.',
            ].join('\n');
            void injectGuidance(client, input.sessionID, sealGuidance, seenMessageIds);
        },
    };
};
// OpenCode's plugin loader requires a default export — a named export alone
// is never picked up, regardless of install method (local path, npm, or git).
// Confirmed missing and fixed live against real OpenCode 1.19.6
// (gramatr/gramatr#7579): without this, the plugin fails to load with
// "Plugin export is not a function" and every hook above is dead code that
// never runs, no matter how correct the hook wiring itself is.
export default GramatrPlugin;
//# sourceMappingURL=index.v1.js.map