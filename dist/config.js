/**
 * config.ts — this package's canonical env-access surface (rubric C1).
 *
 * `scripts/lint/check-process-env.ts` flags `process.env.X` reads anywhere
 * under `packages/opencode-plugin/src/` except here — every other file
 * resolves credentials/config through this module instead of reading
 * `process.env` inline.
 */
/**
 * Treats the literal strings `"null"` / `"undefined"` and any empty/whitespace
 * value as absent (returns `''`), mirroring `sanitizeEnvToken` in
 * `@gramatr/mcp`'s `config-runtime.ts` — not imported directly since this
 * package is deliberately dependency-free (git-mirror distribution ships
 * only `dist/`, so a cross-package runtime dependency would have to be
 * bundled or re-published, not just declared).
 */
export function sanitizeEnvToken(raw) {
    if (!raw)
        return '';
    const trimmed = raw.trim();
    if (trimmed === '' || trimmed === 'null' || trimmed === 'undefined')
        return '';
    return raw;
}
/**
 * Resolves a static grāmatr API key from the environment, same precedence
 * `@gramatr/mcp`'s own resolution chain uses: `GRAMATR_API_KEY` (canonical),
 * falling back to the legacy `GRAMATR_TOKEN` alias. Returns `''` when
 * neither is set (or both sanitize to empty), signaling "fall through to
 * OAuth Device Authorization" to the caller.
 */
export function resolveApiKeyFromEnv() {
    return sanitizeEnvToken(process.env.GRAMATR_API_KEY) || sanitizeEnvToken(process.env.GRAMATR_TOKEN);
}
/**
 * Canonical default when `GRAMATR_URL` is unset — the public MCP URL. The REST
 * endpoints live at the same host without the `/mcp` segment (see
 * `resolveRestBaseFromEnv`). Kept here, the package's env-access home, so the
 * hot-path route client and the MCP self-registration agree on one default.
 */
export const DEFAULT_MCP_URL = 'https://api.gramatr.com/mcp';
/**
 * Resolves the REST API base (no trailing slash, no `/mcp` suffix) for
 * `POST /api/v1/route`. `GRAMATR_URL` carries the MCP URL (e.g.
 * `https://api.gramatr.com/mcp`); the REST endpoints live at the same host
 * without the `/mcp` segment, so we strip it — a faithful port of
 * `gramatr_plugin/client.py`'s `resolve_rest_base` (which itself mirrors
 * `ups-route.ts`'s `remoteUrl.replace(/\/mcp$/, '')`). Poisoned literals
 * (`"null"` / `"undefined"` / empty) fall back to the default.
 */
export function resolveRestBaseFromEnv() {
    const raw = sanitizeEnvToken(process.env.GRAMATR_URL).trim() || DEFAULT_MCP_URL;
    let base = raw.replace(/\/+$/, '');
    if (base.endsWith('/mcp'))
        base = base.slice(0, -'/mcp'.length);
    return base.replace(/\/+$/, '');
}
//# sourceMappingURL=config.js.map