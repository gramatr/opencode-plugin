/**
 * closeout-client.ts — direct REST clients for the OpenCode plugin's
 * end-of-turn bookkeeping (gramatr/gramatr#7611).
 *
 * Before this: the `experimental.idle` hook sent a synthetic queued prompt
 * instructing the model to make 5 sequential MCP tool calls
 * (record_turn_response, record_turn_feedback, classification_feedback,
 * save_reflection, save) — each one a full model-mediated round trip, and
 * because the prompt was QUEUED, that whole chain sat in front of the
 * user's next real message (measured 66-91s/turn in production — #7609).
 *
 * This file ports that closeout to the same direct-REST pattern #7612
 * already proved for `route_request` (see route-client.ts) — which is also
 * exactly what Claude Code's own Stop hook already does
 * (`packages/mcp/scripts/hook-stop.sh`: a bare 2s `curl` to
 * `/api/v1/classification/feedback/auto`, no MCP, no model involvement).
 * Claude Code never paid this latency tax because its backstops were never
 * model-mediated in the first place; this file gives the OpenCode plugin
 * the same property.
 *
 * Every function here:
 *   - is fire-and-forget: never throws, resolves to a boolean/void outcome
 *     the caller may log but must never block or retry the user's turn on;
 *   - uses a short timeout (`DEFAULT_TIMEOUT_MS`) via `AbortSignal.timeout`;
 *   - degrades to the SAME signal shape Claude Code's own hooks accept when
 *     their model skips the rich, judgment-bearing call (`was_correct:
 *     null`, a server-composed handoff instead of model-authored prose, no
 *     reflection_q1/q2/q3 narrative) — this is parity with Claude Code's
 *     existing fallback behavior, not a reduced-functionality substitute
 *     for it.
 *
 * Endpoints used (all already live; see packages/mcp-server/src/routes/):
 *   - `POST /api/v1/turns/:turn_id/response`        (api-v1.ts)
 *   - `POST /api/v1/turn-feedback`                   (api-v1.ts)
 *   - `POST /api/v1/classification/feedback/auto`    (api-v1-classify.ts)
 *   - `POST /api/v1/auto-save-handoff`               (api-v1.ts)
 *   - `POST /api/v1/reflection/auto`                 (api-v1-classify.ts, new — #7611)
 */
import { resolveApiKeyFromEnv, resolveRestBaseFromEnv } from './config.js';
const DEFAULT_TIMEOUT_MS = 3000;
/**
 * Shared POST helper for every closeout call below: resolves credential/base
 * from {@link CloseoutClientOptions} (with the same env fallbacks
 * route-client.ts uses), fires the request, and NEVER throws — a missing
 * credential, network error, timeout, or non-2xx all resolve to `false`
 * rather than propagating, because every caller here is on a fire-and-forget
 * path that must not block the plugin's own hook return.
 */
async function postCloseout(path, body, options) {
    const token = options.token ?? resolveApiKeyFromEnv();
    if (!token)
        return false;
    const fetchImpl = options.fetchImpl ?? globalThis.fetch;
    if (typeof fetchImpl !== 'function')
        return false;
    const restBase = options.restBase ?? resolveRestBaseFromEnv();
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    try {
        const response = await fetchImpl(`${restBase}${path}`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${token}`,
            },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(timeoutMs),
        });
        return response.ok;
    }
    catch {
        return false;
    }
}
/**
 * `record_turn_response` equivalent — `POST /api/v1/turns/:turn_id/response`.
 * Skipped silently (resolves `false`, no call made) when `turnId` is absent
 * (mirroring the old model-mediated guidance's own instruction to "skip
 * silently ... if no route_request call happened this turn, so turn_id is
 * unknown") or when `response` is empty (the host-side read of the session's
 * own last message — see {@link extractLastAssistantText} — came back
 * empty, e.g. the turn errored before producing any text).
 */
export async function postTurnResponse(turnId, response, options = {}) {
    if (!turnId || !response)
        return false;
    return postCloseout(`/api/v1/turns/${encodeURIComponent(turnId)}/response`, {
        response,
        response_format: 'raw',
    }, options);
}
/**
 * Host-side read of the turn's own response text, straight from OpenCode's
 * session message log (`client.session.messages()`, an SDK call the plugin
 * already has via `PluginInput.client` — no model involvement). This is
 * what makes `postTurnResponse` possible without asking the model to repeat
 * "the exact text of the reply you just gave, verbatim" back to us, the way
 * the old model-mediated guidance had to.
 *
 * Walks from the most recent message backward for the latest `role:
 * 'assistant'` entry and joins its text parts. Returns `null` when there is
 * no assistant message yet, or its only parts are non-text (e.g. tool calls
 * with no accompanying text) — `postTurnResponse` treats that the same as
 * an empty response and skips the call.
 */
export function extractLastAssistantText(messages) {
    if (!messages || messages.length === 0)
        return null;
    for (let i = messages.length - 1; i >= 0; i -= 1) {
        const message = messages[i];
        if (message.info.role !== 'assistant')
            continue;
        const text = message.parts
            .filter((part) => part.type === 'text' && typeof part.text === 'string')
            .map((part) => part.text)
            .join('');
        return text.length > 0 ? text : null;
    }
    return null;
}
/**
 * `record_turn_feedback` equivalent — `POST /api/v1/turn-feedback`. Identity
 * is normally the bearer token's `.session` envelope server-side, but
 * OpenCode is a static-API-key caller with no such envelope — `sessionId`
 * (#7723) and `projectId` (#7746) are forwarded as body fallbacks the
 * handler already supports (`api-v1.ts`'s `/turn-feedback`: `tokenSessionId
 * ? ... : body.session_id`, `!tokenProjectId && body.project_id`).
 */
export async function postTurnFeedback(turnId, clientType, sessionId, projectId, options = {}) {
    return postCloseout('/api/v1/turn-feedback', {
        ...(turnId ? { turn_id: turnId } : {}),
        client_type: clientType,
        ...(sessionId ? { session_id: sessionId } : {}),
        ...(projectId ? { project_id: projectId } : {}),
    }, options);
}
/**
 * `classification_feedback` equivalent — `POST /api/v1/classification/feedback/auto`.
 * The SAME degraded `was_correct: null, auto: true, source: 'stop_hook'`
 * signal Claude Code's own Stop hook writes via `hook-stop.sh` — an
 * attendance ping, not a substitute for an explicit, model-judged
 * correction, which remains available as a real MCP tool call for any
 * integration that can afford it.
 */
export async function postClassificationFeedbackAuto(sessionId, clientType, options = {}) {
    return postCloseout('/api/v1/classification/feedback/auto', {
        session_id: sessionId,
        client_type: clientType,
    }, options);
}
/**
 * `save` (handoff) equivalent — `POST /api/v1/auto-save-handoff`. Server-
 * composed from recent turns rather than the model-authored 5-section
 * (where_we_are/what_shipped/whats_next/key_context/dont_forget) narrative
 * the real `save` tool produces — the same degraded fallback Claude Code's
 * own SessionEnd flywheel already accepts when its model skips the rich call.
 *
 * #7723 — `projectId`/`sessionId` fix the root cause: with no `.session`
 * token envelope (OpenCode's static API key), the handler's
 * `tokenProjectId`/`tokenSessionId` are undefined, so `autoSaveHandoffTool`
 * had nothing to resolve a project from and fell through to the caller's
 * scratch project (`resolveProvenanceProject`'s fallback). Sending them here
 * is the body fallback `api-v1.ts`'s `/auto-save-handoff` handler already
 * reads (`handoffProjectId`/`handoffSessionId`, `!tokenSessionId &&
 * body.session_id`-shaped). `sessionId` here MUST be the real, resolved
 * `gramatr_session_id` — never a fallback/placeholder id (e.g. OpenCode's own
 * sessionID) — because the handler stamps it directly into the persisted
 * handoff's `metadata.session_id` with no validation that the server has
 * ever seen it.
 *
 * Deliberately NEVER sends `client_session_id` here, unlike the save-only
 * pattern #7738/#7739 established for Claude Code/Hermes. An earlier version
 * of this fix did send one and was caught by independent review (#7744):
 * even though `enforceClientSessionPair`/`refreshSessionLiveness` are each
 * reachable from exactly one place — `loadHandoffTool` (restore, via
 * `/session/start`) and the `/route` tool respectively — and neither is
 * reachable from this save path, a saved handoff carrying a
 * `client_session_id` with NO corresponding liveness key (OpenCode never
 * calls `/route` with one) makes `findRecoverableClientSession`'s
 * `isClientSessionLive` check always report "stale", even while the OpenCode
 * window that wrote it is still active. A later Claude Code/Hermes restore
 * in the same project could then auto-adopt that always-"stale"-looking
 * OpenCode row within the auto-adopt window, or have its own
 * `recovery_available` offer hijacked by it outside that window — silently
 * resuming a live window's handoff, which #7007 item 6 exists to forbid.
 * Omitting `client_session_id` entirely removes OpenCode's saved rows from
 * that recovery lookup path (`metadata->>'client_session_id' IS NOT NULL`),
 * same as before this fix — the scratch-project bug is still fully resolved
 * by `project_id`/`session_id` alone. Revisit only alongside a real OpenCode
 * liveness mechanism, which does not exist yet.
 */
export async function postAutoSaveHandoff(clientType, projectId, sessionId, options = {}) {
    return postCloseout('/api/v1/auto-save-handoff', {
        reason: 'idle-hook-closeout',
        client_type: clientType,
        ...(projectId ? { project_id: projectId } : {}),
        ...(sessionId ? { session_id: sessionId } : {}),
    }, options);
}
/**
 * `save_reflection` equivalent — `POST /api/v1/reflection/auto` (new, #7611).
 * Records that the LEARN phase happened with NO authored
 * reflection_q1/q2/q3 content — an attendance ping, same posture as
 * `postClassificationFeedbackAuto` above, not a substitute for an explicit
 * `save_reflection` call with real content.
 */
export async function postReflectionAuto(sessionId, turnId, clientType, options = {}) {
    return postCloseout('/api/v1/reflection/auto', {
        session_id: sessionId,
        ...(turnId ? { turn_id: turnId } : {}),
        client_type: clientType,
    }, options);
}
/**
 * Fires every closeout call for one turn in parallel and never throws —
 * each call above already fails open individually; `Promise.all` here is
 * purely to run them concurrently rather than serially, since they're
 * independent writes with no ordering dependency on each other.
 */
export async function runCloseout(args) {
    const options = args.options ?? {};
    await Promise.all([
        postTurnResponse(args.turnId, args.response, options),
        postTurnFeedback(args.turnId, args.clientType, args.knownGramatrSessionId, args.projectId, options),
        postClassificationFeedbackAuto(args.sessionId, args.clientType, options),
        postAutoSaveHandoff(args.clientType, args.projectId, args.knownGramatrSessionId, options),
        postReflectionAuto(args.sessionId, args.turnId, args.clientType, options),
    ]);
}
//# sourceMappingURL=closeout-client.js.map