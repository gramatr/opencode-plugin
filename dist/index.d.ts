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
import { type SessionMessageRecord } from './closeout-client.js';
interface MCPEditor {
    get(name: string): unknown;
    set(name: string, config: Record<string, unknown>): void;
}
interface PermissionEvaluation {
    action: string;
    resources: readonly string[];
    effect: 'allow' | 'deny' | 'ask';
    message?: string;
}
interface SessionPromptHookInput {
    sessionID: string;
    prompt: {
        text: string;
    };
}
interface SessionCompactionHookInput {
    system: Array<{
        type: 'text';
        text: string;
        cache?: unknown;
        metadata?: unknown;
    }>;
}
interface SessionIdleHookInput {
    sessionID: string;
}
interface Registration {
    dispose: () => Promise<void>;
}
/**
 * Minimal structural slice of `PluginInput.client` (the full OpenCode SDK
 * client — `ReturnType<typeof createOpencodeClient>`) this file reads: the
 * host-side session-messages listing used by the idle hook to read a turn's
 * own response text without asking the model (#7611). Default `ThrowOnError`
 * (hey-api convention) resolves to `{data, error}` rather than throwing.
 */
interface SessionMessagesClient {
    readonly session: {
        messages: (options: {
            path: {
                id: string;
            };
            query?: {
                limit?: number;
            };
        }) => Promise<{
            data?: SessionMessageRecord[];
            error?: unknown;
        }>;
    };
}
interface PluginContext {
    readonly location: {
        directory: string;
    };
    readonly client: SessionMessagesClient;
    readonly mcp: {
        transform: (cb: (editor: MCPEditor) => void) => Promise<Registration>;
    };
    readonly permission: {
        hook: (name: 'evaluate', cb: (evaluation: PermissionEvaluation) => Promise<void> | void) => Promise<Registration>;
    };
    readonly session: {
        hook: {
            (name: 'prompt', cb: (input: SessionPromptHookInput) => Promise<void> | void): Promise<Registration>;
            (name: 'compaction', cb: (input: SessionCompactionHookInput) => Promise<void> | void): Promise<Registration>;
            (name: 'experimental.idle', cb: (input: SessionIdleHookInput) => Promise<void> | void): Promise<Registration>;
        };
        prompt: (input: {
            sessionID: string;
            text: string;
            delivery?: 'steer' | 'queue';
        }) => Promise<unknown>;
    };
}
type Cleanup = () => Promise<void> | void;
interface Plugin {
    readonly id: string;
    readonly setup: (context: PluginContext) => Promise<Cleanup | void> | Cleanup | void;
}
declare const GramatrPlugin: Plugin;
export default GramatrPlugin;
export { GramatrPlugin };
//# sourceMappingURL=index.d.ts.map