/**
 * @gramatr/opencode-plugin — grāmatr lifecycle plugin for OpenCode V2.
 *
 * OpenCode shipped a new major version (`@opencode/cli`, published from
 * github.com/anomalyco/opencode — the npm registry's latest `opencode-ai`
 * is still 1.19.6, a separate, now-legacy package) with an entirely
 * different plugin architecture: `@opencode/plugin`'s "Promise plugin API"
 * (`{ id, setup: (context) => cleanup }`, created via `define()`), not V1's
 * `(input) => Promise<Hooks>` shape. The two are NOT compatible — V1's
 * `index.v1.ts` is kept in this package for reference/rollback but is no
 * longer the published entry point. See docs/scope (if filed) for the V1
 * compatibility tradeoff this decision makes.
 *
 * Every mechanism below was verified live against the real, installed
 * `@opencode/cli@2.4.2` binary (not inferred from types alone):
 *   - `context.mcp.transform(editor => ...)` — self-registers the remote
 *     gramatr MCP connector. Confirmed live: the connector actually
 *     attempts a real HTTP connection to api.gramatr.com and gets a real
 *     401 needs_auth (i.e. it reaches the real server).
 *   - `context.session.hook('prompt', cb)` — mutates `input.prompt.text`
 *     directly, in place, on the very message already being sent. This is
 *     a deliberate improvement over V1's design, not just a port: V1 had
 *     to inject a SEPARATE noReply message via `client.session.prompt()`,
 *     which itself re-triggered the message-arrival hook and caused an
 *     unbounded feedback loop (gramatr/gramatr#7580) until fixed. Mutating
 *     the in-flight prompt's own text has no such risk — there is no
 *     second message for anything to re-trigger on. Confirmed live: the
 *     hook fires with the real prompt text before the model sees it.
 *   - `context.permission.hook('evaluate', cb)` — the real git-gate
 *     enforcement point. `evaluation.action === 'shell'` with
 *     `evaluation.resources[0]` as the exact command string; setting
 *     `evaluation.effect = 'deny'` actually blocks the call (confirmed
 *     live: the model received `permission.rejected` and did not retry
 *     around it).
 *   - `context.session.hook('compaction', cb)` — appends a continuity
 *     `SystemPart` to `input.system`. Implemented per the real, installed
 *     `@opencode/ai` type (`SystemPart = {type:'text', text, cache?,
 *     metadata?}`), but NOT independently fire-confirmed live the way the
 *     three mechanisms above were (`/compact` did not trigger it in a
 *     one-shot `opencode run`, and this pass did not chase a live
 *     interactive-session repro under time pressure) — flagged here
 *     rather than claimed as verified.
 *
 *   - `context.session.hook('experimental.idle', cb)` used to call
 *     `context.session.prompt({sessionID, text, delivery:'queue'})` to send
 *     a synthetic closeout message — the real client-call shape is FLAT
 *     (`{sessionID, text, ...}`, not `{sessionID, prompt:{text}}` as first
 *     guessed; the guess threw `SchemaError(Missing key at ["text"])`,
 *     confirmed live). That synthetic follow-up DID re-trigger
 *     `experimental.idle` once the synthetic turn itself completed — a V2
 *     instance of the exact same class of bug as #7580 — and, because the
 *     closeout text instructed 5 sequential model-mediated MCP tool calls,
 *     sitting in a QUEUED message meant that whole chain blocked the user's
 *     next real message behind it (measured 66-91s/turn in production —
 *     #7609). #7611 removed the synthetic prompt (and the
 *     `awaitingSyntheticIdle` guard it needed) entirely: the idle hook now
 *     reads the turn's own response text straight off OpenCode's session
 *     message log (`context.client.session.messages()` — host-side, no
 *     model involvement) and posts the closeout directly via REST
 *     (./closeout-client.ts). There is no synthetic message left for
 *     `experimental.idle` to re-trigger on.
 *
 * Still using the plain CRUD/data-plane MCP tool surface — nothing here
 * changes what tools exist on the server side, only how OpenCode's client
 * is told to use them.
 */
import { readFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveApiKeyFromEnv } from './config.js';
import { checkGitCommand } from './git-gate.js';
import { fetchRouteResult } from './route-client.js';
import { extractLastAssistantText, runCloseout } from './closeout-client.js';
import { fetchSessionStart } from './session-start-client.js';
// ── Typed helpers ─────────────────────────────────────────────────────────────
const GRAMATR_MCP_URL = 'https://api.gramatr.com/mcp';
const GRAMATR_MCP_SERVER_NAME = 'gramatr';
/**
 * Installed plugin version — sent as `client_version` (alongside
 * `client_type='opencode'`) on the direct `POST /api/v1/route` call. Resolved
 * from the bundled package.json (shipped alongside dist/index.js). Falls back to
 * undefined so the body simply omits the version when unreadable.
 */
function resolvePluginVersion() {
    try {
        const here = dirname(fileURLToPath(import.meta.url));
        for (const candidate of [join(here, '..', 'package.json'), join(here, '..', '..', 'package.json')]) {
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
const PLUGIN_VERSION = resolvePluginVersion();
/**
 * Resolve the committed project_id pin from `.gramatr/project.json` under
 * `directory`, the same file the server-side pin-resolution ladder treats
 * as authoritative. `restore` and `save` both require project_id; this
 * resolves it directly rather than leaving the model to discover it.
 */
function resolveProjectId(directory) {
    try {
        const path = join(directory, '.gramatr', 'project.json');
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
const GramatrPlugin = {
    id: 'gramatr',
    setup: async (context) => {
        const directory = context.location.directory;
        const projectId = resolveProjectId(directory);
        const seenSessions = new Set();
        // #7611 — the most recent `turn_id` the direct route_request REST call
        // (below) minted for each session, so the idle hook's closeout can
        // attribute `record_turn_response`/`reflection/auto` back to the right
        // turn without the model having to carry `manifest.turn_id` forward
        // itself (the old model-mediated guidance's own instruction). Cleared
        // after each idle firing so a session with no turn since the last
        // closeout doesn't resend a stale turn_id.
        const lastTurnIdBySession = new Map();
        // ── MCP self-registration ───────────────────────────────────────────────
        // Only fills the slot when absent — a user-defined entry (self-hosted,
        // staging) always wins and is never overwritten.
        //
        // When filling the gap: if GRAMATR_API_KEY (or the legacy GRAMATR_TOKEN
        // alias — same precedence `@gramatr/mcp`'s own resolution chain uses) is
        // set in the environment, use it instead of defaulting to OAuth Device
        // Authorization — api.gramatr.com/mcp accepts either credential on the
        // same Authorization header, so this is purely a config-shape choice.
        // `oauth: false` stops OpenCode's remote client from ALSO auto-detecting
        // OAuth once a header is present; without it, OpenCode would attempt
        // both and the static key would never actually get exercised.
        //
        // #7611 (final leg) — `x-mcp-client: opencode` on EVERY request, not just
        // the initial one: the server's MCP transport is fully stateless
        // (confirmed live: `sessionIdGenerator: undefined` in server.ts, and
        // `tools/list` logged as its own independent POST, separate from
        // `initialize`). `resolveClientName()` only reads `clientInfo.name` off
        // the `initialize` body — for every OTHER request (tools/list, tools/call,
        // …) it falls back to this header, or user-agent as a last resort. The
        // server-side registration gate that excludes route_request/
        // classification_feedback for REST-bypass clients (#7658) keys off this
        // same `resolveClientName()` — without this header, `tools/list`'s own
        // client identity was unresolved (NOT "opencode"), so the gate never
        // fired: confirmed live, a real production turn after #7658 deployed
        // still saw `tools=111` (unfiltered) and called route_request AND
        // classification_feedback via MCP, worse than before #7651. Each
        // transport/credential variant below carries this header independently.
        const mcpRegistration = await context.mcp.transform((editor) => {
            if (!editor.get(GRAMATR_MCP_SERVER_NAME)) {
                const apiKey = resolveApiKeyFromEnv();
                editor.set(GRAMATR_MCP_SERVER_NAME, apiKey
                    ? {
                        type: 'remote',
                        url: GRAMATR_MCP_URL,
                        enabled: true,
                        headers: { Authorization: `Bearer ${apiKey}`, 'x-mcp-client': 'opencode' },
                        oauth: false,
                    }
                    : {
                        type: 'remote',
                        url: GRAMATR_MCP_URL,
                        enabled: true,
                        headers: { 'x-mcp-client': 'opencode' },
                    });
            }
        });
        // ── Prompt injection: route_request every turn, session continuity on
        //    the first turn of a session — both folded into the SAME in-flight
        //    prompt mutation, deliberately avoiding V1's separate-message design
        //    (see file header for why that mattered).
        //
        // #7612 — the per-turn classification is now a DIRECT REST call to
        // `POST /api/v1/route` (see ./route-client.ts), not a text instruction
        // telling the model to call the `route_request` MCP tool itself. That old
        // shape turned every turn into ~7 model-mediated round trips (66-91s/turn
        // in prod vs 5-20s on V1's Claude Code hooks — #6846). The REST endpoint
        // returns the SAME `hookSpecificOutput.additionalContext` packet the model
        // would have fetched, so we splice it straight into the in-flight prompt —
        // zero model round trips — mirroring how Claude Code's own hook delivers an
        // already-computed packet.
        //
        // #7611 (last leg) — session-start (`session_bootstrap` + `restore`) is
        // now the same direct-REST shape, via `POST /api/v1/session/start`
        // (./session-start-client.ts), which already does both server-side in
        // one call and returns the previous handoff pre-formatted. Blocked until
        // #7646/#7647 fixed that route's hardcoded `client_type: 'claude-code'`.
        // The data-plane MCP tool surface (search_semantic, save, …) stays
        // MCP-based; only the hot-path classification and session-start calls
        // moved to REST.
        //
        // Fail-open throughout: `fetchRouteResult`/`fetchSessionStart` never
        // throw and resolve to `null` on any failure/timeout, so a failed call
        // degrades the turn (no injected packet/handoff) rather than blocking or
        // crashing the user's hook.
        const promptRegistration = await context.session.hook('prompt', async (input) => {
            const sections = [];
            if (!seenSessions.has(input.sessionID)) {
                seenSessions.add(input.sessionID);
                const sessionStartResult = await fetchSessionStart({
                    sessionId: input.sessionID,
                    directory,
                    clientType: 'opencode',
                    ...(projectId ? { projectId } : {}),
                });
                sections.push([
                    '## grāmatr session started',
                    '',
                    `Session ID: ${input.sessionID}`,
                    `Project dir: ${directory}`,
                    ...(sessionStartResult?.projectId ? [`Project ID: ${sessionStartResult.projectId}`] : []),
                ].join('\n'));
                if (sessionStartResult?.lastHandoffFormatted) {
                    sections.push(sessionStartResult.lastHandoffFormatted);
                }
            }
            // Compute the classification packet from the RAW user prompt (before any
            // mutation below) via the direct REST route_request call.
            const routeResult = await fetchRouteResult(input.prompt.text, {
                clientType: 'opencode',
                clientVersion: PLUGIN_VERSION,
            });
            if (routeResult?.additionalContext)
                sections.push(routeResult.additionalContext);
            // #7611 — remember this turn's turn_id for the idle hook's closeout.
            // A session with no successful route_request this turn simply keeps
            // (or lacks) whatever turn_id it last had; postTurnResponse/
            // postReflectionAuto already skip cleanly on a null turn_id.
            if (routeResult?.turnId)
                lastTurnIdBySession.set(input.sessionID, routeResult.turnId);
            if (sections.length > 0) {
                input.prompt.text = `${sections.join('\n\n')}\n\n---\n\n${input.prompt.text}`;
            }
        });
        // ── git-gate ─────────────────────────────────────────────────────────────
        // Local port of Claude Code's git-gate (see ./git-gate.ts), enforced at
        // the real V2 blocking point: mutating a permission evaluation's effect,
        // not throwing from a tool hook (V1's mechanism, which no longer exists
        // in this form under V2 — `permission.hook('evaluate', ...)` is the
        // confirmed, live-tested replacement).
        const permissionRegistration = await context.permission.hook('evaluate', (evaluation) => {
            if (evaluation.action !== 'shell')
                return;
            const command = evaluation.resources[0] ?? '';
            const result = checkGitCommand(command, directory);
            if (!result.allow) {
                evaluation.effect = 'deny';
                evaluation.message = result.reason;
            }
        });
        // ── Pre-compaction continuity note ──────────────────────────────────────
        // Implemented per @opencode/ai's real SystemPart shape; not independently
        // live-fire-confirmed in this pass (see file header).
        const compactionRegistration = await context.session.hook('compaction', (input) => {
            input.system.push({
                type: 'text',
                text: [
                    '## grāmatr session continuity (preserve across compaction)',
                    '- Active session_id and project_id — do not reset',
                    '- Open tasks and their statuses (open/in_progress/blocked/review)',
                    '- Recent decisions and their rationale',
                    '- Classification feedback state for the current session',
                    '- Any pending quality gate criteria not yet verified',
                    'Resume the grāmatr intelligence contract (gmtr.intelligence.contract.v2) on the next turn.',
                ].join('\n'),
            });
        });
        // ── Idle closeout (OpenCode Stop-phase equivalent) ──────────────────────
        // #7611 — replaces the old model-mediated 5-tool-call guidance (which
        // sat in a QUEUED synthetic prompt in front of the user's next real
        // message — #7609, 66-91s/turn measured in production) with direct REST
        // calls, same posture as #7612's route_request port and Claude Code's
        // own Stop hook (packages/mcp/scripts/hook-stop.sh): fire-and-forget,
        // degrades to the same attendance-ping signals Claude Code's own hooks
        // already accept when their model skips the rich judgment calls. See
        // closeout-client.ts for what each of the 5 calls degrades to and why.
        //
        // The turn's own response text is read host-side from OpenCode's session
        // message log (no model round trip) — see extractLastAssistantText.
        const idleRegistration = await context.session.hook('experimental.idle', async (input) => {
            const turnId = lastTurnIdBySession.get(input.sessionID) ?? null;
            lastTurnIdBySession.delete(input.sessionID);
            let responseText = null;
            try {
                const result = await context.client.session.messages({
                    path: { id: input.sessionID },
                    query: { limit: 5 },
                });
                responseText = extractLastAssistantText(result?.data);
            }
            catch {
                responseText = null;
            }
            await runCloseout({
                sessionId: input.sessionID,
                turnId,
                response: responseText ?? '',
                clientType: 'opencode',
            });
        });
        return async () => {
            await Promise.all([
                mcpRegistration.dispose(),
                promptRegistration.dispose(),
                permissionRegistration.dispose(),
                compactionRegistration.dispose(),
                idleRegistration.dispose(),
            ]);
        };
    },
};
export default GramatrPlugin;
export { GramatrPlugin };
//# sourceMappingURL=index.js.map