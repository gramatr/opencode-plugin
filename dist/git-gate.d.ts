/**
 * git-gate.ts — local port of Claude Code's `packages/mcp/src/hooks/git-gate.ts`
 * for OpenCode's `tool.execute.before` hook.
 *
 * OpenCode's plugin API has no typed `client.callTool()` yet (#6846, upstream),
 * so this cannot delegate to the server-side git-gate MCP tool the way Claude
 * Code's generated hook does. The pattern set below is a deliberate duplicate
 * of the source-of-truth logic in `packages/mcp/src/hooks/git-gate.ts` — NOT a
 * reimplementation from scratch — so the two stay comparable until #7564
 * (epic #7565) extracts a shared package once OpenCode's coverage is current.
 *
 * Gates enforced (mirrors the source exactly):
 *   1. git reset --hard and the other destructive forms (force-push to any
 *      branch, clean -f, branch -D, whole-tree checkout/restore) — denied (requires explicit user
 *      confirmation via `! <command>` in the OpenCode prompt).
 *   2. git push to main/master — denied, token-aware (handles refspecs like
 *      `local:remote`, and never substring-matches a branch name that merely
 *      CONTAINS "main"/"master", e.g. `feature/fix-main-bug`).
 *   3. git tag (creation, not inspection) — requires build artifacts for the
 *      current version. Monorepo (pnpm-workspace.yaml / package.json
 *      `workspaces`) and single-package aware; Rust (Cargo.toml) projects are
 *      skipped (CI builds those on tag push); ecosystem-less repos are
 *      allowed through.
 *
 * No external deps: pure Node built-ins (fs, path) — same constraint as the
 * source file, so this stays easy to diff against it.
 */
export interface BuildCheckResult {
    ok: boolean;
    reason?: string;
}
/**
 * True iff workDir is a monorepo (pnpm-workspace.yaml present, or
 * package.json declares a non-empty `workspaces` array).
 */
export declare function isMonorepo(workDir: string): boolean;
/**
 * Returns absolute paths to each workspace package directory.
 * Source priority: pnpm-workspace.yaml, then package.json `workspaces`.
 */
export declare function listWorkspacePackages(workDir: string): string[];
/**
 * True iff the package.json declares any `dist/`-targeted entry.
 */
export declare function packageDeclaresDistEntry(pkgJson: Record<string, unknown>): boolean;
/**
 * Verify a single package: dist/ exists, has .js files, and no src/**\/*.ts
 * is newer than the newest dist/ file. Packages that don't declare a
 * dist/ entry are skipped (ok:true).
 */
export declare function verifyPackageBuilt(pkgPath: string): BuildCheckResult;
/**
 * Top-level entry — verify build artifacts for the working tree before a
 * tag is allowed. Single-package and monorepo aware.
 */
export declare function verifyBuildBeforeTag(workDir: string, version: string): BuildCheckResult;
type GateResult = {
    allow: boolean;
    reason?: string;
};
/**
 * Check whether a Bash command triggers any git behavioral gate.
 * Exported for direct unit testing.
 */
export declare function checkGitCommand(command: string, cwd?: string): GateResult;
export {};
//# sourceMappingURL=git-gate.d.ts.map