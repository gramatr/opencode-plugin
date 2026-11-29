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
 *   - `context.session.hook('experimental.idle', cb)` calling
 *     `context.session.prompt({sessionID, text, delivery:'queue'})` — the
 *     real client-call shape is FLAT (`{sessionID, text, ...}`, not
 *     `{sessionID, prompt:{text}}` as first guessed; the guess threw
 *     `SchemaError(Missing key at ["text"])`, confirmed live). With the
 *     correct shape, sending this synthetic follow-up DOES re-trigger
 *     `experimental.idle` once the synthetic turn itself completes — a V2
 *     instance of the exact same class of bug as #7580, confirmed live by
 *     watching it fire 20+ times in a row before this guard was added. Fix:
 *     an `awaitingSyntheticIdle` Set<sessionID> — set it right before
 *     sending the synthetic prompt, and on the hook's NEXT firing for that
 *     session, if the flag is set, clear it and return without sending
 *     again. Confirmed live: exactly 2 idle events per real turn (the real
 *     one, then the synthetic one being swallowed), never more.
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
// ── Typed helpers ─────────────────────────────────────────────────────────────
const GRAMATR_MCP_URL = 'https://api.gramatr.com/mcp';
const GRAMATR_MCP_SERVER_NAME = 'gramatr';
/**
 * Installed plugin version — baked into the route_request guidance so the
 * agent passes client_version + client_type='opencode'. Resolved from the
 * bundled package.json (shipped alongside dist/index.js). Falls back to
 * undefined so the guidance simply omits the version when unreadable.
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
        const mcpRegistration = await context.mcp.transform((editor) => {
            if (!editor.get(GRAMATR_MCP_SERVER_NAME)) {
                const apiKey = resolveApiKeyFromEnv();
                editor.set(GRAMATR_MCP_SERVER_NAME, apiKey
                    ? {
                        type: 'remote',
                        url: GRAMATR_MCP_URL,
                        enabled: true,
                        headers: { Authorization: `Bearer ${apiKey}` },
                        oauth: false,
                    }
                    : { type: 'remote', url: GRAMATR_MCP_URL, enabled: true });
            }
        });
        // ── Prompt injection: route_request every turn, session continuity on
        //    the first turn of a session — both folded into the SAME in-flight
        //    prompt mutation, deliberately avoiding V1's separate-message design
        //    (see file header for why that mattered).
        const promptRegistration = await context.session.hook('prompt', (input) => {
            const clientFields = PLUGIN_VERSION
                ? `client_type='opencode', client_version='${PLUGIN_VERSION}'`
                : "client_type='opencode'";
            const sections = [];
            if (!seenSessions.has(input.sessionID)) {
                seenSessions.add(input.sessionID);
                const restoreInstruction = projectId
                    ? `Call \`restore\` with project_id='${projectId}' to load context from the previous session.`
                    : "Call `restore` with the project_id session_bootstrap's response resolves (restore's only required field) to load context from the previous session.";
                sections.push([
                    '## grāmatr session started',
                    '',
                    `Session ID: ${input.sessionID}`,
                    `Project dir: ${directory}`,
                    ...(projectId ? [`Project ID: ${projectId}`] : []),
                    '',
                    'Call `session_bootstrap` to initialize this session, then:',
                    restoreInstruction,
                ].join('\n'));
            }
            sections.push([
                '## grāmatr intelligence contract',
                '',
                `Call \`route_request\` (with ${clientFields}) before responding to this message.`,
                '',
                'Follow the returned gmtr.intelligence.contract.v2 packet: classification,',
                'directives.hard_gates, directives.behavioral_rules, process.phase_template,',
                'and process.quality_gate_config. Create quality gate criteria before building.',
                '',
                'The packet may also name MCP resource URIs to read at THINK/PLAN/VERIFY',
                '(e.g. gramatr://enrichment/<ref_id>/reverse-engineering,',
                'gramatr://enrichment/<ref_id>/quality-gates). Read them with the',
                "`read_mcp_resource` tool ({server:'gramatr', uri:<the full URI>}), or",
                "`read_surface` (kind='enrichment', uri=<uri>) if that tool is unavailable.",
            ].join('\n'));
            input.prompt.text = `${sections.join('\n\n')}\n\n---\n\n${input.prompt.text}`;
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
        // ── Idle guidance (OpenCode Stop-phase equivalent) ──────────────────────
        // Ported from V1's session.idle guidance (record_turn_response,
        // record_turn_feedback, classification_feedback, save_reflection, save).
        // OpenCode has no deterministic Stop hook under V2 either — this is a
        // request, not an enforced gate. See file header for the loop this hook
        // caused before the awaitingSyntheticIdle guard, and why it's needed.
        const awaitingSyntheticIdle = new Set();
        const idleRegistration = await context.session.hook('experimental.idle', async (input) => {
            if (awaitingSyntheticIdle.has(input.sessionID)) {
                awaitingSyntheticIdle.delete(input.sessionID);
                return;
            }
            awaitingSyntheticIdle.add(input.sessionID);
            const idleProjectId = projectId;
            const saveArgs = 'project_id (required' +
                (idleProjectId
                    ? `, resolved: '${idleProjectId}'`
                    : " — read .gramatr/project.json's project.project_id, or call session_bootstrap if that file is absent") +
                "), platform='opencode' (required), and a 5-section handoff";
            const idleGuidance = [
                '## grāmatr session idle (OpenCode Stop-phase equivalent)',
                '',
                'OpenCode has no deterministic Stop hook — this is a request, not an',
                'enforced gate; the model must actually act on it. Before ending the',
                'session, call these grāmatr MCP tools:',
                '',
                "1. `record_turn_response` — args: turn_id (the `manifest.turn_id` value",
                '   returned by the route_request call you just made this turn — do not',
                '   invent one), response (the exact text of the reply you just gave,',
                "   verbatim), response_format='raw'. Captures the RESPONSE side of this",
                '   turn — route_request already auto-persisted the prompt side server-side;',
                '   without this call the response is never recorded. Skip silently (do not',
                '   block on it) if no route_request call happened this turn, so turn_id is',
                '   unknown.',
                "2. `record_turn_feedback` — args: client_session_id, client_type='opencode',",
                '   stop_reason (if known). Records this turn ended, closing the turn-feedback loop.',
                '3. `classification_feedback` — args: was_correct (boolean, required),',
                '   original_prompt (required), and EITHER timestamp (ISO string, from this',
                "   turn's route_request packet — never guess/fabricate it) OR",
                '   packet_unavailable=true if no real packet was delivered this turn.',
                "   Also pass client_type='opencode', agent_name='OpenCode'.",
                '4. `save_reflection` — args: task_description, effort_level, reflection_q1/q2/q3,',
                '   criteria_count/criteria_passed/criteria_failed. Captures what worked, what did',
                '   not, and what a smarter AI would do differently.',
                `5. \`save\` — args: ${saveArgs}`,
                '   (where_we_are, what_shipped, whats_next, key_context, dont_forget) for the',
                '   next session.',
            ].join('\n');
            try {
                await context.session.prompt({ sessionID: input.sessionID, text: idleGuidance, delivery: 'queue' });
            }
            catch {
                /* non-fatal — matches route_request's own posture on a failed piggyback merge */
            }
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