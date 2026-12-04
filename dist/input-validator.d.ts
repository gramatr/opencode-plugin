/**
 * input-validator.ts — local port of Claude Code's
 * `packages/mcp/src/hooks/input-validator.ts` for OpenCode's
 * `tool.execute.before` hook.
 *
 * `@gramatr/opencode-plugin` is a standalone PUBLISHED npm package with no
 * dependency on `@gramatr/mcp` (private, deprecated — see its package.json).
 * As with `git-gate.ts`, this is a deliberate duplicate of the source-of-truth
 * logic, not a reimplementation from scratch, so the two stay comparable
 * until #7564 (epic #7565) extracts a shared package.
 *
 * Only the two checks with a genuine OpenCode-side equivalent risk are
 * ported (#7559):
 *
 *   1. MCP tool required-field validation. grāmatr's own MCP tools are
 *      reachable from an OpenCode session exactly as from Claude Code (the
 *      remote connector declared in opencode.json under the server name
 *      `gramatr` — see `contracts/mcp/opencode-plugin-manifest.yaml`), so a
 *      tool call missing a required field is the same risk on either client.
 *      Hard block (throws), mirroring git-gate's enforcement mechanism —
 *      the source's "allow:false" PreToolUse deny has no closer OpenCode
 *      analogue than a thrown error.
 *
 *   2. Contract enforcement on Write/Edit targeting this monorepo's own
 *      `packages/*\/src/*.ts` files. An OpenCode session editing THIS repo
 *      hits the exact same hardcoded-enum risk a Claude Code session would —
 *      nothing about the client changes what counts as a contract violation
 *      in grāmatr's own source tree. The source treats this as a WARNING
 *      (`allow: true` + `permissionDecisionReason`), which Claude Code
 *      surfaces to the model as an advisory. OpenCode's `tool.execute.before`
 *      has no return channel for an allow-with-advisory — `output` here only
 *      carries `args` (see `@opencode-ai/plugin`'s `Hooks["tool.execute.before"]`
 *      type), and the only way to affect the call at all is to throw. This
 *      port therefore degrades the warning to a stderr diagnostic (never
 *      blocks), which is the closest non-blocking analogue available on this
 *      hook surface.
 *
 * NOT ported from the source (scoped out deliberately, not an oversight):
 *   - The #2658 phase-advisory telemetry (`logPhaseAdvisory`) — reads
 *     `getLatestClassification` from the client-side classification cache,
 *     a Claude-Code-only SQLite-backed cache with no OpenCode equivalent
 *     (OpenCode has no local classification-cache read path at all; the
 *     plugin's connector model routes classification through prompt
 *     injection, not a local cache lookup — see index.ts's file header).
 *   - The `entity_type` `validValues` enum check — the source itself never
 *     actually enforces this (see `validate()`'s own comment: the
 *     freshness-sensitive enum check moved server-side in #7215). Only the
 *     field-presence check the source's `validate()` actually runs is
 *     ported here.
 *   - `isOtherServersMcpTool` / the `mcp__<server>__<tool>` collision guard —
 *     that guard exists because Claude Code's own MCP tool-naming convention
 *     is `mcp__<server>__<tool>`, so a short name collision with another
 *     installed server is possible. OpenCode's MCP tool surface is named
 *     `<server>-<tool>` / `<server>_<tool>` (confirmed by the `"my-mcp*"` /
 *     `"mymcp_*"` glob examples in OpenCode's own tools/permissions docs —
 *     `docs/reference/platform-docs/secondary/opencode-plugin-mcp.md`), so
 *     `extractGramatrToolShortName` below only ever strips a literal
 *     `gramatr_` / `gramatr-` prefix — it can't collide with another
 *     server's tool the way a shared `mcp__` prefix could.
 *
 * No external deps: pure Node built-ins (fs via content string matching,
 * no fs calls at all) — same constraint `git-gate.ts` states for itself.
 */
/**
 * Per-grāmatr-tool required field names. Deliberate duplicate of the
 * field-presence rules `packages/mcp/src/hooks/generated/schema-constants.ts`'s
 * `TOOL_INPUT_RULES` actually enforces (field presence only — see this file's
 * header for why `validValues` is not ported). Keep in sync by hand until
 * #7564 extracts a shared package; a drift here only makes this hook more
 * permissive than the source, never less safe, since an unlisted/renamed
 * tool just falls through to `{ allow: true }`.
 */
export declare const GRAMATR_TOOL_REQUIRED_FIELDS: Record<string, string[]>;
/**
 * Resolve an OpenCode tool name (e.g. `gramatr_create_entity`,
 * `gramatr-create_entity`, or a bare `create_entity`) to the short grāmatr
 * tool name used as the `GRAMATR_TOOL_REQUIRED_FIELDS` key, or `undefined`
 * when the tool isn't one of grāmatr's own. Exported for direct unit testing.
 */
export declare function extractGramatrToolShortName(toolName: string): string | undefined;
/**
 * Check a grāmatr MCP tool call's args for missing required fields. Returns
 * `{ allow: true }` for any tool that isn't one of grāmatr's own — this is
 * deliberately narrow, matching the source's own scoping (it never validates
 * another server's tool against grāmatr's schema).
 */
export declare function checkMcpToolInput(toolName: string, args: Record<string, unknown>): {
    allow: boolean;
    reason?: string;
};
/**
 * Check file content for banned patterns. Returns a warning string if
 * violations are found, or undefined if clean. Exported for direct unit
 * testing (matches the source's own export).
 */
export declare function checkContractViolations(filePath: string, content: string): string | undefined;
/**
 * Extract the target file path and new content from a Write or Edit tool
 * call's args. OpenCode's built-in Write/Edit tool arg key casing isn't
 * published in `@opencode-ai/plugin`'s type surface (the tool implementations
 * themselves live in OpenCode's closed-source server, not this npm package),
 * so this checks every plausible key spelling rather than guessing one —
 * tolerant by construction, same invariant `project-write-guard.ts`'s own
 * `extractFilePathArg` documents for the identical reason.
 */
export declare function extractWriteTarget(toolName: string, args: Record<string, unknown>): {
    filePath: string;
    content: string;
} | undefined;
//# sourceMappingURL=input-validator.d.ts.map