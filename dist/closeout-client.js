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
 * `record_turn_feedback` equivalent — `POST /api/v1/turn-feedback`. Records
 * that the turn ended; identity/session comes from the bearer token's
 * `.session` envelope server-side, same as the MCP tool's own resolution.
 */
export async function postTurnFeedback(turnId, clientType, options = {}) {
    return postCloseout('/api/v1/turn-feedback', {
        ...(turnId ? { turn_id: turnId } : {}),
        client_type: clientType,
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
 */
export async function postAutoSaveHandoff(clientType, options = {}) {
    return postCloseout('/api/v1/auto-save-handoff', {
        reason: 'idle-hook-closeout',
        client_type: clientType,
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
        postTurnFeedback(args.turnId, args.clientType, options),
        postClassificationFeedbackAuto(args.sessionId, args.clientType, options),
        postAutoSaveHandoff(args.clientType, options),
        postReflectionAuto(args.sessionId, args.turnId, args.clientType, options),
    ]);
}
//# sourceMappingURL=closeout-client.js.map