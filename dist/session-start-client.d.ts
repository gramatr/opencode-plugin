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
export interface SessionStartClientOptions {
    /** Bearer token; defaults to {@link resolveApiKeyFromEnv}. */
    token?: string;
    /** REST base URL; defaults to {@link resolveRestBaseFromEnv}. */
    restBase?: string;
    /** Per-call timeout in ms (default 3000). */
    timeoutMs?: number;
    /** Injectable `fetch` for tests; defaults to the global. */
    fetchImpl?: typeof fetch;
}
export interface SessionStartResult {
    /**
     * The canonical gramatr session (the interaction id) — `gramatr_session_id`
     * in the response body, NOT the top-level `session_id` field (that one just
     * echoes the caller's own OpenCode sessionID back, per api-v1.ts's
     * `/session/start` handler comment). #7725 — this was previously read off
     * the wrong field and ended up unused by every caller, so every `/route`
     * and closeout call for the session omitted `session_id` entirely and
     * landed under a synthetic `session-fallback-<turnId>` row server-side.
     */
    sessionId: string | null;
    /** The project_id sessionStartTool resolved, if any. */
    projectId: string | null;
    /** The previous session's handoff, pre-formatted for display — `null` when none was found. */
    lastHandoffFormatted: string | null;
}
/**
 * Bootstraps the session and loads its last handoff in one REST call,
 * replacing the model-mediated `session_bootstrap` + `restore` pair.
 * Returns `null` on any failure (no credential, network error, timeout, or
 * non-2xx) — the caller treats that identically to "nothing to inject".
 */
export declare function fetchSessionStart(args: {
    sessionId: string;
    directory: string;
    projectId?: string;
    clientType: string;
}, options?: SessionStartClientOptions): Promise<SessionStartResult | null>;
//# sourceMappingURL=session-start-client.d.ts.map