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
export interface RouteRequestOptions {
    /** `client_type` sent in the body (server reads it; identity is NOT derived from it). */
    clientType?: string;
    /** Optional `client_version` (e.g. the plugin version) — server tolerates its absence. */
    clientVersion?: string;
    /**
     * The gramatr session (`gramatr_session_id` from `/session/start`, #7725) —
     * forwarded as `session_id` in the body. Safe for this static-API-key
     * caller specifically: `rejectIdentityMismatch` only 403s a body
     * `session_id` that CONFLICTS with a `.session` token envelope's own
     * session_id, and an API-key caller has no such envelope (no
     * `tokenSessionId`), so `api-v1.ts`'s `/route` handler accepts this value
     * (`!tokenSessionId && typeof body.session_id === 'string'`) instead of
     * every turn silently landing under a synthetic `session-fallback-<turnId>`
     * row. Omit when not yet known (first turn, or a failed `/session/start`).
     */
    sessionId?: string;
    /**
     * The resolved gramatr project (#7742) — forwarded as `project_id` in the
     * body. Safe for this static-API-key caller for the same reason `sessionId`
     * is: `api-v1.ts`'s `/route` handler only forwards a caller `project_id`
     * when there is no `.session` token project to force (`!tokenProjectId`),
     * and an API-key caller never has one. Clears `boundToScratchTerminal` on
     * the server once sent, which activates `persistUserProjectSession` for
     * this session going forward — the same write path Hermes's REST `/route`
     * caller already exercises (`gramatr_plugin/client.py:261-264`), just newly
     * enabled for OpenCode. Omit when unresolved (first turn before
     * `/session/start` responds and no local `.gramatr/project.json` pin).
     */
    projectId?: string;
    /** Bearer token; defaults to {@link resolveApiKeyFromEnv} (GRAMATR_API_KEY > GRAMATR_TOKEN). */
    token?: string;
    /** REST base URL; defaults to {@link resolveRestBaseFromEnv} (GRAMATR_URL, `/mcp` stripped). */
    restBase?: string;
    /** Per-attempt timeout in ms (default 3000). */
    timeoutMs?: number;
    /** Additional retries beyond the first attempt, transient-only (default 1). */
    maxRetries?: number;
    /** Injectable `fetch` for tests; defaults to the global. */
    fetchImpl?: typeof fetch;
}
/** Result shape for {@link fetchRouteResult} — the full outcome of a route call. */
export interface RouteResult {
    /** `hookSpecificOutput.additionalContext`, or `null` when there's nothing to inject. */
    additionalContext: string | null;
    /**
     * The envelope's `turn_id` (gramatr/gramatr#7611) — threaded through to the
     * closeout calls (`record_turn_response`, `reflection/auto`) so they can
     * attribute back to the turn this packet was minted for, same as the
     * model-mediated `record_turn_response` call used to require the model
     * to carry `manifest.turn_id` forward itself. `null` when absent or when
     * the call didn't succeed.
     */
    turnId: string | null;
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
export declare function fetchRouteResult(prompt: string, options?: RouteRequestOptions): Promise<RouteResult | null>;
/**
 * Back-compat wrapper over {@link fetchRouteResult} that returns just the
 * `additionalContext` string — the shape every caller needed before #7611
 * added `turnId` to the envelope. Prefer `fetchRouteResult` for new callers
 * that need `turnId` too (e.g. the closeout path).
 */
export declare function fetchRouteContext(prompt: string, options?: RouteRequestOptions): Promise<string | null>;
//# sourceMappingURL=route-client.d.ts.map