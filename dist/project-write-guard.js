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
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve as resolvePath } from 'node:path';
const GRAMATR_DIR = '.gramatr';
/**
 * Find the project root by walking upward from `startDir` to the nearest
 * ancestor that contains a `.gramatr/` directory. Exact duplicate of
 * `packages/mcp/src/hooks/lib/project-state.ts`'s `findProjectRoot` (minus
 * the `canonicalizeWorktree` option, which this check never needs — it has
 * no sub-agent-worktree concept of its own).
 */
export function findProjectRoot(startDir) {
    let dir = startDir;
    for (;;) {
        if (existsSync(join(dir, GRAMATR_DIR)))
            return dir;
        const parent = dirname(dir);
        if (parent === dir)
            return startDir; // hit filesystem root, no match
        dir = parent;
    }
}
/**
 * Resolve the project identity (`project_id`, falling back to `slug`) a
 * given directory's nearest `.gramatr/` ancestor identifies, or `null` when
 * nothing identifies it (no `.gramatr/project.json` anywhere on the walk to
 * the filesystem root, or the file is unreadable/malformed). Exported for
 * direct unit testing.
 */
export function resolveProjectIdentity(startDir) {
    const root = findProjectRoot(startDir);
    const corePath = join(root, GRAMATR_DIR, 'project.json');
    if (!existsSync(corePath))
        return null;
    try {
        const raw = JSON.parse(readFileSync(corePath, 'utf8'));
        const projectId = raw.project?.project_id || raw.project_id;
        const slug = raw.project?.slug || raw.slug;
        return projectId || slug || null;
    }
    catch {
        return null;
    }
}
/**
 * Check whether a Write/Edit's target path belongs to a different project
 * than the given cwd's own project root. Exported for direct unit testing.
 *
 * Tolerant throughout, matching the source's own invariant: any failure to
 * resolve either side's identity allows the write — this hook must never be
 * the reason a legitimate write fails.
 */
export function checkProjectWrite(filePath, cwd) {
    if (!filePath)
        return { decision: 'allow' };
    const ownIdentity = resolveProjectIdentity(cwd);
    if (!ownIdentity) {
        // This session has no resolvable project identity of its own yet —
        // nothing to compare against. Allow (fail open).
        return { decision: 'allow' };
    }
    const absoluteTarget = resolvePath(cwd, filePath);
    const targetIdentity = resolveProjectIdentity(dirname(absoluteTarget));
    if (!targetIdentity) {
        // Target path has no project pin of its own (e.g. a brand-new
        // directory, a scratch/tmp path) — nothing to disagree with. Allow.
        return { decision: 'allow' };
    }
    if (targetIdentity === ownIdentity) {
        return { decision: 'allow' };
    }
    return {
        decision: 'deny',
        reason: `This session is rooted in project "${ownIdentity}", but ${absoluteTarget} belongs to a ` +
            `different project ("${targetIdentity}"). OpenCode's tool.execute.before hook has no "ask" ` +
            `primitive (unlike Claude Code's PreToolUse — see gramatr/gramatr#7220), so a cross-project ` +
            'write here is hard-denied rather than prompted. If this cross-project write is deliberate, ' +
            'write the file via the bash tool instead of write/edit.',
    };
}
//# sourceMappingURL=project-write-guard.js.map