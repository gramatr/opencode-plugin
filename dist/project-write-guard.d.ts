/**
 * project-write-guard.ts — local port of Claude Code's
 * `packages/mcp/src/hooks/project-write-guard.ts` for OpenCode's
 * `tool.execute.before` hook.
 *
 * Risk (#7559 — same trigger the source cites for itself, #6888/#6889): an
 * OpenCode session rooted in one repo can be asked to work in a DIFFERENT
 * repo and write that other repo's files directly via the `write`/`edit`
 * tool, while the session itself stays rooted elsewhere. That risk is
 * entirely client-agnostic — it's about which `.gramatr/` a target path
 * resolves to on disk, not about which AI client issued the write — so it
 * applies to OpenCode exactly as it does to Claude Code.
 *
 * Degraded enforcement, documented: the source's #7220 fix made the
 * cross-project branch return `permissionDecision: "ask"` (a real interactive
 * approval prompt), not a hard `"deny"`, because an intentional cross-repo
 * write is a legitimate, approvable action. OpenCode's `tool.execute.before`
 * hook has no "ask" primitive at all — per `@opencode-ai/plugin`'s `Hooks`
 * type, this hook can only run to completion (allow) or throw (hard block);
 * there is no partial return that surfaces an approval prompt the way
 * Claude Code's four-valued `permissionDecision` does. This port therefore
 * falls back to a hard deny — the same tradeoff the source itself made
 * BEFORE #7220 (see its own header history) — rather than silently skipping
 * the check or inventing an "ask" that this hook surface can't deliver.
 * The deny message names the bypass explicitly (write via the `bash` tool
 * instead, which this hook doesn't gate) so a deliberate cross-project write
 * still has a path forward, same as git-gate's own denies document their
 * `! <command>` escape.
 *
 * Scoped-down port of `resolveProjectIdentity`: the source's version calls
 * the full `readProjectState`, which also merges `runtime.json`, folds
 * legacy `settings.json`/`git-context.json`, and reconstructs session state
 * — none of which this check needs (it only ever compares `project_id`/
 * `slug`). This reads just `.gramatr/project.json` directly, current nested
 * shape or pre-#3289 legacy flat shape. `@gramatr/opencode-plugin` has no
 * dependency on `@gramatr/mcp` (private, deprecated) to import the full
 * accessor from, so this is a deliberate narrow duplicate, not the full
 * module — see `git-gate.ts`'s own header for the same pattern.
 *
 * No external deps: pure Node built-ins (fs, path) — same constraint
 * `git-gate.ts` states for itself.
 */
/**
 * Find the project root by walking upward from `startDir` to the nearest
 * ancestor that contains a `.gramatr/` directory. Exact duplicate of
 * `packages/mcp/src/hooks/lib/project-state.ts`'s `findProjectRoot` (minus
 * the `canonicalizeWorktree` option, which this check never needs — it has
 * no sub-agent-worktree concept of its own).
 */
export declare function findProjectRoot(startDir: string): string;
/**
 * Resolve the project identity (`project_id`, falling back to `slug`) a
 * given directory's nearest `.gramatr/` ancestor identifies, or `null` when
 * nothing identifies it (no `.gramatr/project.json` anywhere on the walk to
 * the filesystem root, or the file is unreadable/malformed). Exported for
 * direct unit testing.
 */
export declare function resolveProjectIdentity(startDir: string): string | null;
/**
 * Check whether a Write/Edit's target path belongs to a different project
 * than the given cwd's own project root. Exported for direct unit testing.
 *
 * Tolerant throughout, matching the source's own invariant: any failure to
 * resolve either side's identity allows the write — this hook must never be
 * the reason a legitimate write fails.
 */
export declare function checkProjectWrite(filePath: string, cwd: string): {
    decision: 'allow' | 'deny';
    reason?: string;
};
//# sourceMappingURL=project-write-guard.d.ts.map