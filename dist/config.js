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
//# sourceMappingURL=config.js.map