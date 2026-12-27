/**
 * route-client.ts — direct REST client for grāmatr's `POST /api/v1/route`.
 *
 * This is the TypeScript port of `packages/hermes-plugin/gramatr_plugin/client.py`
 * (gramatr/gramatr#7612). `route_request` is also exposed as a plain,
 * token-authenticated REST endpoint independent of MCP
 * (`packages/mcp-server/src/routes/api-v1.ts`, `router.post('/route', ...)`),
 * so the per-turn classification can be a single HTTP POST instead of the
 * ~7-round-trip, model-mediated "ask the model to call the MCP tool" dance the
 * OpenCode `prompt` hook used before (66-91s/turn in prod — see #6846). The
 * response envelope is byte-compatible with the packet Claude Code's own hook
 * mechanism already consumes.
 *
 * Hot-path budget (the model is waiting on this call):
 *   - short timeout (3s default) via `AbortSignal.timeout`;
 *   - at most ONE retry, only for transient failures (network error / timeout /
 *     5xx). A 4xx (bad key, 403 gating refusal, malformed request) is terminal —
 *     it will not succeed on retry and only adds latency to a turn that is
 *     already going to degrade;
 *   - FAIL-OPEN on every error: the turn must still proceed, so each non-success
 *     outcome resolves to `null` (never throws, never blocks the hook).
 *
 * Built-in `fetch` only (global on Node 22+) — no HTTP-library dependency, in
 * keeping with this package's zero-extra-dependency posture.
 */
import { resolveApiKeyFromEnv, resolveRestBaseFromEnv } from './config.js';
const ROUTE_PATH = '/api/v1/route';
const DEFAULT_TIMEOUT_MS = 3000;
const DEFAULT_MAX_RETRIES = 1;
const DEFAULT_CLIENT_TYPE = 'opencode';
/**
 * Pull `hookSpecificOutput.additionalContext` and the top-level `turn_id` out
 * of the parsed `/api/v1/route` envelope, defensively. Each value is read
 * field-by-field and is NEVER spread/merged/assigned into application
 * state — only already-narrowed primitives are lifted out — so there is no
 * prototype-pollution sink here (F-3d). A missing/empty/non-string field
 * yields `null`, not a throw.
 */
function extractRouteResult(parsed) {
    const hookOutput = parsed.hookSpecificOutput;
    const additionalContextRaw = typeof hookOutput === 'object' && hookOutput !== null
        ? hookOutput.additionalContext
        : undefined;
    const turnIdRaw = parsed.turn_id;
    return {
        additionalContext: typeof additionalContextRaw === 'string' && additionalContextRaw.length > 0
            ? additionalContextRaw
            : null,
        turnId: typeof turnIdRaw === 'string' && turnIdRaw.length > 0 ? turnIdRaw : null,
    };
}
async function attemptRoute(fetchImpl, url, token, body, timeoutMs) {
    let response;
    try {
        response = await fetchImpl(url, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                // Token bytes are never logged (same discipline as client.py / ups-route.ts).
                Authorization: `Bearer ${token}`,
            },
            body,
            signal: AbortSignal.timeout(timeoutMs),
        });
    }
    catch {
        // Network error, DNS failure, connection reset, or an abort fired by the
        // timeout signal — all transient, all worth exactly one retry.
        return { kind: 'transient' };
    }
    // 5xx is transient; any other non-2xx (401/403/400/404/…) is terminal.
    if (response.status >= 500)
        return { kind: 'transient' };
    if (!response.ok)
        return { kind: 'terminal' };
    let parsed;
    try {
        parsed = await response.json();
    }
    catch {
        // A well-delivered-but-garbage body is terminal: retrying just burns latency.
        return { kind: 'terminal' };
    }
    // Shape guard (F-3d): a null / array / scalar where an object is expected is
    // rejected, not coerced.
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        return { kind: 'terminal' };
    }
    return { kind: 'ok', result: extractRouteResult(parsed) };
}
/**
 * Classify `prompt` against `POST /api/v1/route` and return the full
 * {@link RouteResult} (`additionalContext` + `turnId`), or `null` when the
 * call didn't produce one at all (no credential, a gating refusal, or any
 * failure/timeout). NEVER throws — the caller is on the user's hot path and
 * must be able to proceed regardless of the outcome.
 *
 * Identity (user_id / project_id / session_id) is derived server-side from the
 * bearer token and MUST NOT be sent — `api-v1.ts`'s `rejectIdentityMismatch`
 * returns 403 if the body asserts a conflicting value. Only `prompt`,
 * `client_type`, and optional `client_version` go in the body.
 */
export async function fetchRouteResult(prompt, options = {}) {
    const token = options.token ?? resolveApiKeyFromEnv();
    // No usable credential → skip the call entirely (mirrors client.py's
    // `has_token` guard). The MCP connector may still auth via OAuth, but the
    // REST route needs a bearer token we can read here.
    if (!token)
        return null;
    const fetchImpl = options.fetchImpl ?? globalThis.fetch;
    if (typeof fetchImpl !== 'function')
        return null;
    const restBase = options.restBase ?? resolveRestBaseFromEnv();
    const url = `${restBase}${ROUTE_PATH}`;
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
    const body = JSON.stringify({
        prompt,
        client_type: options.clientType ?? DEFAULT_CLIENT_TYPE,
        ...(options.clientVersion ? { client_version: options.clientVersion } : {}),
        ...(options.sessionId ? { session_id: options.sessionId } : {}),
        ...(options.projectId ? { project_id: options.projectId } : {}),
    });
    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
        const outcome = await attemptRoute(fetchImpl, url, token, body, timeoutMs);
        if (outcome.kind === 'ok')
            return outcome.result;
        if (outcome.kind === 'terminal')
            return null;
        // transient — retry if budget remains, otherwise fail open.
    }
    return null;
}
/**
 * Back-compat wrapper over {@link fetchRouteResult} that returns just the
 * `additionalContext` string — the shape every caller needed before #7611
 * added `turnId` to the envelope. Prefer `fetchRouteResult` for new callers
 * that need `turnId` too (e.g. the closeout path).
 */
export async function fetchRouteContext(prompt, options = {}) {
    const result = await fetchRouteResult(prompt, options);
    return result?.additionalContext ?? null;
}
//# sourceMappingURL=route-client.js.map