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
export declare function sanitizeEnvToken(raw: string | undefined): string;
/**
 * Resolves a static grāmatr API key from the environment, same precedence
 * `@gramatr/mcp`'s own resolution chain uses: `GRAMATR_API_KEY` (canonical),
 * falling back to the legacy `GRAMATR_TOKEN` alias. Returns `''` when
 * neither is set (or both sanitize to empty), signaling "fall through to
 * OAuth Device Authorization" to the caller.
 */
export declare function resolveApiKeyFromEnv(): string;
/**
 * Canonical default when `GRAMATR_URL` is unset — the public MCP URL. The REST
 * endpoints live at the same host without the `/mcp` segment (see
 * `resolveRestBaseFromEnv`). Kept here, the package's env-access home, so the
 * hot-path route client and the MCP self-registration agree on one default.
 */
export declare const DEFAULT_MCP_URL = "https://api.gramatr.com/mcp";
/**
 * Resolves the REST API base (no trailing slash, no `/mcp` suffix) for
 * `POST /api/v1/route`. `GRAMATR_URL` carries the MCP URL (e.g.
 * `https://api.gramatr.com/mcp`); the REST endpoints live at the same host
 * without the `/mcp` segment, so we strip it — a faithful port of
 * `gramatr_plugin/client.py`'s `resolve_rest_base` (which itself mirrors
 * `ups-route.ts`'s `remoteUrl.replace(/\/mcp$/, '')`). Poisoned literals
 * (`"null"` / `"undefined"` / empty) fall back to the default.
 */
export declare function resolveRestBaseFromEnv(): string;
//# sourceMappingURL=config.d.ts.map