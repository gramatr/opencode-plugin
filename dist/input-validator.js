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
// ── MCP tool required-field validation ──
/**
 * Per-grāmatr-tool required field names. Deliberate duplicate of the
 * field-presence rules `packages/mcp/src/hooks/generated/schema-constants.ts`'s
 * `TOOL_INPUT_RULES` actually enforces (field presence only — see this file's
 * header for why `validValues` is not ported). Keep in sync by hand until
 * #7564 extracts a shared package; a drift here only makes this hook more
 * permissive than the source, never less safe, since an unlisted/renamed
 * tool just falls through to `{ allow: true }`.
 */
export const GRAMATR_TOOL_REQUIRED_FIELDS = {
    create_entity: ['name', 'entity_type', 'project_id'],
    update_entity: ['entity_id'],
    add_observation: ['entity_id', 'content'],
    search_semantic: ['query'],
    search_entities: [],
    create_relation: ['source_entity_id', 'target_entity_id', 'relation_type'],
    mark_entity_inactive: ['entity_id'],
    mark_observation_inactive: ['observation_id'],
    reactivate_entity: ['entity_id'],
    get_entities: ['entity_ids'],
    list_entities: [],
};
/**
 * Resolve an OpenCode tool name (e.g. `gramatr_create_entity`,
 * `gramatr-create_entity`, or a bare `create_entity`) to the short grāmatr
 * tool name used as the `GRAMATR_TOOL_REQUIRED_FIELDS` key, or `undefined`
 * when the tool isn't one of grāmatr's own. Exported for direct unit testing.
 */
export function extractGramatrToolShortName(toolName) {
    if (toolName in GRAMATR_TOOL_REQUIRED_FIELDS)
        return toolName;
    for (const sep of ['_', '-']) {
        const prefix = `gramatr${sep}`;
        if (toolName.startsWith(prefix)) {
            const candidate = toolName.slice(prefix.length);
            if (candidate in GRAMATR_TOOL_REQUIRED_FIELDS)
                return candidate;
        }
    }
    return undefined;
}
/**
 * Check a grāmatr MCP tool call's args for missing required fields. Returns
 * `{ allow: true }` for any tool that isn't one of grāmatr's own — this is
 * deliberately narrow, matching the source's own scoping (it never validates
 * another server's tool against grāmatr's schema).
 */
export function checkMcpToolInput(toolName, args) {
    const shortName = extractGramatrToolShortName(toolName);
    if (!shortName)
        return { allow: true };
    const fields = GRAMATR_TOOL_REQUIRED_FIELDS[shortName] ?? [];
    for (const field of fields) {
        const value = args[field];
        if (value === undefined || value === null || value === '') {
            return {
                allow: false,
                reason: `Missing required field "${field}" for ${shortName}. Provide a non-empty value.`,
            };
        }
    }
    return { allow: true };
}
/** Exact duplicate of the source's `CONTRACT_BANNED_PATTERNS`. */
const CONTRACT_BANNED_PATTERNS = [
    {
        label: 'hardcoded effort-level enum (instant/fast/standard/…)',
        regex: /['"`]instant['"`]\s*,\s*['"`]fast['"`]\s*,\s*['"`]standard['"`]/,
        fix: "Import EFFORT_LEVELS from '@gramatr/mcp/hooks/generated/schema-constants.js' instead of hardcoding.",
    },
    {
        label: 'hardcoded intent-type enum array (search/retrieve/create/update/…)',
        regex: /\[\s*['"`]search['"`]\s*,\s*['"`]retrieve['"`]\s*,\s*['"`]create['"`]\s*,\s*['"`]update['"`]/,
        fix: "Import INTENT_TYPES from '@gramatr/mcp/hooks/generated/schema-constants.js' instead of hardcoding.",
    },
    {
        label: "hardcoded memory-tier enum (hot/warm/cold) — concept removed from contracts",
        regex: /['"`]hot['"`]\s*,\s*['"`]warm['"`]\s*,\s*['"`]cold['"`]/,
        fix: "The hot/warm/cold memory-tier concept has been removed. Use MEMORY_SCOPES from schema-constants.js.",
    },
    {
        label: 'inline Zod enum that should import from generated contracts',
        regex: /z\.enum\(\s*\[\s*['"`]/,
        fix: "Use z.enum(EFFORT_LEVELS) / z.enum(INTENT_TYPES) / z.enum(ENTITY_TYPES) — import arrays from '@gramatr/mcp/hooks/generated/schema-constants.js'.",
    },
];
/** Exact duplicate of the source's `isEnforcedPath`. */
function isEnforcedPath(filePath) {
    const p = filePath.replace(/\\/g, '/');
    if (!p.endsWith('.ts'))
        return false;
    if (!/\/packages\/[^/]+\/src\//.test(p))
        return false;
    if (/\/generated\//.test(p))
        return false;
    if (/\.test\./.test(p))
        return false;
    return true;
}
/**
 * Check file content for banned patterns. Returns a warning string if
 * violations are found, or undefined if clean. Exported for direct unit
 * testing (matches the source's own export).
 */
export function checkContractViolations(filePath, content) {
    if (!isEnforcedPath(filePath))
        return undefined;
    const violations = [];
    for (const pattern of CONTRACT_BANNED_PATTERNS) {
        if (pattern.regex.test(content)) {
            violations.push(`  • ${pattern.label}\n    Fix: ${pattern.fix}`);
        }
    }
    if (violations.length === 0)
        return undefined;
    return (`[gramatr contract enforcement] Banned hardcoded enum pattern(s) detected in ${filePath}:\n` +
        violations.join('\n') +
        '\n\nAll classifier enums must be imported from generated/schema-constants.js, not inlined.');
}
/**
 * Extract the target file path and new content from a Write or Edit tool
 * call's args. OpenCode's built-in Write/Edit tool arg key casing isn't
 * published in `@opencode-ai/plugin`'s type surface (the tool implementations
 * themselves live in OpenCode's closed-source server, not this npm package),
 * so this checks every plausible key spelling rather than guessing one —
 * tolerant by construction, same invariant `project-write-guard.ts`'s own
 * `extractFilePathArg` documents for the identical reason.
 */
export function extractWriteTarget(toolName, args) {
    const filePath = (typeof args.filePath === 'string' && args.filePath) ||
        (typeof args.file_path === 'string' && args.file_path) ||
        (typeof args.path === 'string' && args.path) ||
        undefined;
    if (!filePath)
        return undefined;
    if (toolName === 'write') {
        const content = typeof args.content === 'string' ? args.content : undefined;
        if (content !== undefined)
            return { filePath, content };
    }
    if (toolName === 'edit') {
        const content = (typeof args.newString === 'string' && args.newString) ||
            (typeof args.new_string === 'string' && args.new_string) ||
            undefined;
        if (content !== undefined)
            return { filePath, content };
    }
    return undefined;
}
//# sourceMappingURL=input-validator.js.map