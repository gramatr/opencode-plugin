/**
 * session-start-client.ts — direct REST client for the OpenCode plugin's
 * first-turn-of-session bootstrap (gramatr/gramatr#7611, the last leg).
 *
 * Before this: the `prompt` hook's session-start block instructed the model
 * to call two MCP tools itself — `session_bootstrap` then `restore` — each
 * a full model-mediated round trip, on top of whatever `route_request` cost
 * for that same first turn.
 *
 * `POST /api/v1/session/start` (packages/mcp-server/src/routes/api-v1.ts)
 * already does both server-side in one call — `sessionStartTool` then
 * `loadHandoffTool` — and returns the handoff pre-formatted. Reusing it here
 * finishes the same direct-REST port #7612/#7611 already did for
 * `route_request` and the closeout, closing the last model-mediated gap in
 * the per-turn/session-start path. It was blocked until #7646/#7647 fixed
 * the route's hardcoded `client_type: 'claude-code'`, which would otherwise
 * have mislabeled every OpenCode session.
 *
 * Fail-open, same posture as route-client.ts and closeout-client.ts: never
 * throws, resolves to `null` on any failure/timeout so a failed bootstrap
 * degrades the turn (no session-start context injected) rather than
 * blocking or crashing the user's hook.
 */
import { resolveApiKeyFromEnv, resolveRestBaseFromEnv } from './config.js';
const SESSION_START_PATH = '/api/v1/session/start';
const DEFAULT_TIMEOUT_MS = 3000;
/**
 * Pull the fields this file cares about out of `/session/start`'s response
 * body, defensively — field-by-field, never spread/merged into application
 * state, so there is no prototype-pollution sink here (same discipline as
 * route-client.ts's `extractRouteResult`).
 */
function extractSessionStartResult(parsed) {
    const gramatrSessionIdRaw = parsed.gramatr_session_id;
    const projectIdRaw = parsed.project_id;
    const lastHandoff = parsed.last_handoff;
    const formattedRaw = typeof lastHandoff === 'object' && lastHandoff !== null
        ? lastHandoff.formatted
        : undefined;
    return {
        sessionId: typeof gramatrSessionIdRaw === 'string' && gramatrSessionIdRaw.length > 0
            ? gramatrSessionIdRaw
            : null,
        projectId: typeof projectIdRaw === 'string' && projectIdRaw.length > 0 ? projectIdRaw : null,
        lastHandoffFormatted: typeof formattedRaw === 'string' && formattedRaw.length > 0 ? formattedRaw : null,
    };
}
/**
 * Bootstraps the session and loads its last handoff in one REST call,
 * replacing the model-mediated `session_bootstrap` + `restore` pair.
 * Returns `null` on any failure (no credential, network error, timeout, or
 * non-2xx) — the caller treats that identically to "nothing to inject".
 */
export async function fetchSessionStart(args, options = {}) {
    const token = options.token ?? resolveApiKeyFromEnv();
    if (!token)
        return null;
    const fetchImpl = options.fetchImpl ?? globalThis.fetch;
    if (typeof fetchImpl !== 'function')
        return null;
    const restBase = options.restBase ?? resolveRestBaseFromEnv();
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const body = JSON.stringify({
        session_id: args.sessionId,
        cwd: args.directory,
        client_type: args.clientType,
        ...(args.projectId ? { project_id: args.projectId } : {}),
    });
    try {
        const response = await fetchImpl(`${restBase}${SESSION_START_PATH}`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${token}`,
            },
            body,
            signal: AbortSignal.timeout(timeoutMs),
        });
        if (!response.ok)
            return null;
        const parsed = await response.json();
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed))
            return null;
        return extractSessionStartResult(parsed);
    }
    catch {
        return null;
    }
}
//# sourceMappingURL=session-start-client.js.map