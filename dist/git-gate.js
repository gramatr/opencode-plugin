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
 *   1. git reset --hard — denied unconditionally (requires explicit user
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
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
// ── Workspace / build verification helpers (exported for tests) ──
/**
 * True iff workDir is a monorepo (pnpm-workspace.yaml present, or
 * package.json declares a non-empty `workspaces` array).
 */
export function isMonorepo(workDir) {
    if (existsSync(join(workDir, 'pnpm-workspace.yaml')))
        return true;
    try {
        const pkg = JSON.parse(readFileSync(join(workDir, 'package.json'), 'utf8'));
        if (Array.isArray(pkg.workspaces) && pkg.workspaces.length > 0)
            return true;
        if (pkg.workspaces &&
            typeof pkg.workspaces === 'object' &&
            Array.isArray(pkg.workspaces.packages) &&
            (pkg.workspaces.packages.length ?? 0) > 0) {
            return true;
        }
    }
    catch {
        // ignore
    }
    return false;
}
/**
 * Tiny YAML extractor: returns the strings from `packages:` array entries.
 * Handles the simple shape used by pnpm-workspace.yaml. Returns null if the
 * file uses something more complex (so callers can fall back).
 */
function readPnpmWorkspacePatterns(workDir) {
    const yamlPath = join(workDir, 'pnpm-workspace.yaml');
    if (!existsSync(yamlPath))
        return null;
    let body;
    try {
        body = readFileSync(yamlPath, 'utf8');
    }
    catch {
        return null;
    }
    const lines = body.split(/\r?\n/);
    const patterns = [];
    let inPackages = false;
    for (const raw of lines) {
        const line = raw.replace(/#.*$/, '').trimEnd();
        if (!line.trim())
            continue;
        if (/^packages\s*:/.test(line)) {
            inPackages = true;
            continue;
        }
        if (inPackages) {
            // Top-level key (no leading whitespace, ends with ':') ends the array.
            if (/^[A-Za-z0-9_-]+\s*:/.test(line)) {
                inPackages = false;
                continue;
            }
            const m = line.match(/^\s*-\s*(?:"([^"]+)"|'([^']+)'|(\S+))\s*$/);
            if (m) {
                patterns.push(m[1] ?? m[2] ?? m[3] ?? '');
            }
            else {
                // Unknown shape inside packages: bail out.
                return null;
            }
        }
    }
    return patterns;
}
/**
 * Expand a simple glob pattern into directory paths. Supports literal
 * segments and single `*` wildcard segments only. Returns empty list if
 * the pattern uses anything more complex (`**`, character classes, etc.)
 * — caller can decide what to do.
 */
function expandSimpleGlob(workDir, pattern) {
    // Reject `**` and character classes: too complex.
    if (pattern.includes('**') || /[[\]{}]/.test(pattern))
        return null;
    const segments = pattern.split('/').filter((s) => s.length > 0);
    let current = [workDir];
    for (const seg of segments) {
        const next = [];
        if (seg === '*') {
            for (const dir of current) {
                let entries;
                try {
                    entries = readdirSync(dir);
                }
                catch {
                    continue;
                }
                for (const entry of entries) {
                    const full = join(dir, entry);
                    try {
                        if (statSync(full).isDirectory())
                            next.push(full);
                    }
                    catch {
                        // skip unreadable
                    }
                }
            }
        }
        else if (seg.includes('*')) {
            // Partial wildcard inside a segment — treat as too complex.
            return null;
        }
        else {
            for (const dir of current) {
                const full = join(dir, seg);
                try {
                    if (statSync(full).isDirectory())
                        next.push(full);
                }
                catch {
                    // skip
                }
            }
        }
        current = next;
    }
    return current;
}
/**
 * Returns absolute paths to each workspace package directory.
 * Source priority: pnpm-workspace.yaml, then package.json `workspaces`.
 */
export function listWorkspacePackages(workDir) {
    let patterns = readPnpmWorkspacePatterns(workDir);
    if (!patterns) {
        try {
            const pkg = JSON.parse(readFileSync(join(workDir, 'package.json'), 'utf8'));
            if (Array.isArray(pkg.workspaces)) {
                patterns = pkg.workspaces.filter((p) => typeof p === 'string');
            }
            else if (pkg.workspaces &&
                typeof pkg.workspaces === 'object' &&
                Array.isArray(pkg.workspaces.packages)) {
                patterns = pkg.workspaces.packages.filter((p) => typeof p === 'string');
            }
        }
        catch {
            patterns = null;
        }
    }
    if (!patterns || patterns.length === 0)
        return [];
    const out = new Set();
    for (const pat of patterns) {
        const expanded = expandSimpleGlob(workDir, pat);
        if (expanded === null) {
            process.stderr.write(`[gramatr] opencode git-gate: complex glob "${pat}" — falling back to single-package check\n`);
            return [];
        }
        for (const dir of expanded) {
            // Only count directories that have a package.json
            if (existsSync(join(dir, 'package.json')))
                out.add(dir);
        }
    }
    return Array.from(out);
}
/**
 * Walk an `exports` map looking for any string referencing `dist/`.
 */
function exportsReferenceDist(value) {
    if (typeof value === 'string') {
        return /(^|\/)dist\//.test(value);
    }
    if (Array.isArray(value)) {
        return value.some(exportsReferenceDist);
    }
    if (value && typeof value === 'object') {
        return Object.values(value).some(exportsReferenceDist);
    }
    return false;
}
/**
 * True iff the package.json declares any `dist/`-targeted entry.
 */
export function packageDeclaresDistEntry(pkgJson) {
    for (const field of ['main', 'module', 'types', 'typings']) {
        const v = pkgJson[field];
        if (typeof v === 'string' && /(^|\/)dist\//.test(v))
            return true;
    }
    if (exportsReferenceDist(pkgJson.exports))
        return true;
    if (exportsReferenceDist(pkgJson.bin))
        return true;
    return false;
}
/**
 * Recursively find the newest mtime (ms) under a directory. Returns 0 if
 * nothing matches. `predicate` filters file paths.
 */
function newestMtimeUnder(dir, predicate, acc = { mtime: 0, path: '' }) {
    let entries;
    try {
        entries = readdirSync(dir);
    }
    catch {
        return acc;
    }
    for (const entry of entries) {
        const full = join(dir, entry);
        let s;
        try {
            s = statSync(full);
        }
        catch {
            continue;
        }
        if (s.isDirectory()) {
            // Skip nested node_modules
            if (entry === 'node_modules')
                continue;
            newestMtimeUnder(full, predicate, acc);
        }
        else if (s.isFile() && predicate(full)) {
            const m = s.mtimeMs;
            if (m > acc.mtime) {
                acc.mtime = m;
                acc.path = full;
            }
        }
    }
    return acc;
}
/**
 * Verify a single package: dist/ exists, has .js files, and no src/**\/*.ts
 * is newer than the newest dist/ file. Packages that don't declare a
 * dist/ entry are skipped (ok:true).
 */
export function verifyPackageBuilt(pkgPath) {
    const pkgJsonPath = join(pkgPath, 'package.json');
    let pkgJson;
    try {
        pkgJson = JSON.parse(readFileSync(pkgJsonPath, 'utf8'));
    }
    catch {
        // Not a real package — skip silently.
        return { ok: true };
    }
    if (!packageDeclaresDistEntry(pkgJson))
        return { ok: true };
    const pkgName = typeof pkgJson.name === 'string' && pkgJson.name.length > 0 ? pkgJson.name : pkgPath;
    const distDir = join(pkgPath, 'dist');
    if (!existsSync(distDir)) {
        return {
            ok: false,
            reason: `Run pnpm build before tagging. No dist/ directory in ${pkgName}.`,
        };
    }
    const newestDist = newestMtimeUnder(distDir, (p) => p.endsWith('.js'));
    if (newestDist.mtime === 0) {
        return {
            ok: false,
            reason: `Run pnpm build before tagging. No .js files in dist/ for ${pkgName}.`,
        };
    }
    const srcDir = join(pkgPath, 'src');
    if (existsSync(srcDir)) {
        const newestSrc = newestMtimeUnder(srcDir, (p) => (p.endsWith('.ts') || p.endsWith('.tsx')) &&
            !p.endsWith('.d.ts') &&
            !p.endsWith('.test.ts') &&
            !p.endsWith('.test.tsx') &&
            !p.endsWith('.spec.ts') &&
            !p.endsWith('.spec.tsx') &&
            !p.includes('/__tests__/') &&
            !p.includes('/test/'));
        if (newestSrc.mtime > newestDist.mtime) {
            return {
                ok: false,
                reason: `Stale build for ${pkgName}: ${newestSrc.path} newer than dist/. ` +
                    `Re-run pnpm build.`,
            };
        }
    }
    return { ok: true };
}
/**
 * Top-level entry — verify build artifacts for the working tree before a
 * tag is allowed. Single-package and monorepo aware.
 */
export function verifyBuildBeforeTag(workDir, version) {
    if (!version) {
        return {
            ok: false,
            reason: 'Cannot read version from package.json. Run pnpm build before tagging.',
        };
    }
    if (isMonorepo(workDir)) {
        const pkgs = listWorkspacePackages(workDir);
        if (pkgs.length === 0) {
            // Fallback to single-package mode if we couldn't enumerate.
            return verifyPackageBuilt(workDir);
        }
        for (const pkg of pkgs) {
            const r = verifyPackageBuilt(pkg);
            if (!r.ok)
                return r;
        }
        return { ok: true };
    }
    return verifyPackageBuilt(workDir);
}
// #7692 — the entry check used to be `trimmed.startsWith('git ')` against the
// WHOLE command string, and each gate's regex assumed the subcommand
// immediately follows `git`. Two live bypasses found during the Hermes
// plugin's install test (gramatr/gramatr#7677 Unit 0, 2026-12-02): a command
// chain (`cd dir && git reset --hard`) never even starts with `git`, and a
// git global option before the subcommand (`git -C dir reset --hard`) breaks
// the `^git\s+reset\s+--hard` prefix match. Fixed by scanning every
// command-separated segment for a git invocation and normalizing past any
// leading global options before the three gates run.
/** Shell separators that can start a new command within one Bash/shell string. */
const COMMAND_SEPARATOR_RE = /&&|\|\||;|\||\$\(|`|\n/;
/** Split a command into candidate segments, any of which may itself be a git invocation. */
function splitIntoCommandSegments(command) {
    return command
        .split(COMMAND_SEPARATOR_RE)
        .map((s) => s.trim())
        .filter(Boolean);
}
/** Git global options that take their value as a SEPARATE token (`-C <dir>`, not `-C<dir>`). */
const GIT_GLOBAL_FLAGS_WITH_SEPARATE_ARG = new Set([
    '-C',
    '-c',
    '--git-dir',
    '--work-tree',
    '--namespace',
    '--super-prefix',
    '--exec-path',
]);
/**
 * If `segment` is a git invocation (after stripping leading subshell/group
 * wrappers), return it re-pointed past any leading global options so the
 * existing subcommand regexes (which assume the subcommand immediately
 * follows `git`) still match. Returns null for a non-git segment or a bare
 * `git` with no subcommand.
 */
function normalizeGitInvocation(segmentRaw) {
    let segment = segmentRaw;
    while (/^[\s({]/.test(segment))
        segment = segment.slice(1);
    segment = segment.trim();
    if (!/^git(\s|$)/.test(segment))
        return null;
    const tokens = segment.split(/\s+/).filter(Boolean);
    let i = 1; // skip "git" itself
    while (i < tokens.length && tokens[i].startsWith('-') && tokens[i] !== '-') {
        i += GIT_GLOBAL_FLAGS_WITH_SEPARATE_ARG.has(tokens[i]) ? 2 : 1;
    }
    const subcommandTokens = tokens.slice(i);
    if (subcommandTokens.length === 0)
        return null;
    return 'git ' + subcommandTokens.join(' ');
}
/** The three gates, run against one already-normalized git invocation. */
function runGitGatesOnInvocation(normalized, fullCommandForMessage, cwd) {
    // Gate 1: git reset --hard — requires explicit user confirmation
    if (/^git\s+reset\s+--hard/.test(normalized)) {
        return {
            allow: false,
            reason: 'Destructive git command blocked by the gramatr git gate. ' +
                'Ask the user to confirm they want this operation. ' +
                'If they confirm, they can run the command directly by typing `! ' +
                fullCommandForMessage +
                '` in the prompt.',
        };
    }
    // Gate 2: push to main/master (with or without force/flags)
    if (/^git\s+push\b/.test(normalized)) {
        // Tokenize the command and only treat a token as a protected-branch
        // reference if it IS (or refspec-targets) exactly `main`/`master`/
        // `refs/heads/main`/`refs/heads/master` — never a substring match
        // within a longer token (e.g. `feature/fix-main-bug` must NOT match).
        const isProtectedBranchRef = (ref) => ref === 'main' ||
            ref === 'master' ||
            ref === 'refs/heads/main' ||
            ref === 'refs/heads/master' ||
            ref.endsWith('/main') ||
            ref.endsWith('/master');
        const pushesToProtected = normalized.split(/\s+/).some((tok) => {
            if (tok.startsWith('-'))
                return false; // a flag, never a ref
            const colonIdx = tok.indexOf(':');
            // `local:remote` refspec — only the REMOTE side names what the
            // push actually updates.
            return colonIdx !== -1
                ? isProtectedBranchRef(tok.slice(colonIdx + 1))
                : isProtectedBranchRef(tok);
        });
        if (pushesToProtected) {
            return {
                allow: false,
                reason: 'Use a PR to push to main. Direct pushes to main/master are not allowed. ' +
                    'If this is confirmed deliberate, run the command directly by typing `! ' +
                    fullCommandForMessage +
                    '` in the prompt.',
            };
        }
        // Force push to non-protected branches is allowed (standard after rebase)
    }
    // Gate 3: git tag — require binaries built for current version (Node/pnpm only)
    // Rust projects build on CI via tag push — no local artifact check needed.
    // Read-only tag-inspection forms (-l/--list, -v/--verify, -n, --contains,
    // --points-at) are never gated — only tag *creation* triggers this gate.
    const TAG_READ_ONLY_FLAG = /^(-l|--list|-v|--verify|-n|--contains|--points-at)$/;
    if (/^git\s+tag\b/.test(normalized)) {
        const tagArgs = normalized
            .replace(/^git\s+tag\b/, '')
            .trim()
            .split(/\s+/)
            .filter(Boolean);
        // Read-only iff every dash-prefixed token is one of the recognized
        // read-only flags (bare values like tag names/SHAs are fine alongside
        // them) AND at least one such flag is actually present — a bare
        // `git tag v1.0.0` has no flags at all and must fall through to the
        // creation-gate logic below, not be misread as "read-only by default".
        const hasOnlyReadOnlyFlags = tagArgs.every((arg) => TAG_READ_ONLY_FLAG.test(arg) || !arg.startsWith('-'));
        const hasReadOnlyFlag = tagArgs.some((arg) => TAG_READ_ONLY_FLAG.test(arg));
        const isReadOnlyTagCommand = hasOnlyReadOnlyFlags && hasReadOnlyFlag;
        if (!isReadOnlyTagCommand) {
            const workDir = cwd || process.cwd();
            const isRust = existsSync(join(workDir, 'Cargo.toml'));
            const isNode = !isRust && existsSync(join(workDir, 'package.json'));
            if (isRust) {
                // Rust: existing skip behavior, unchanged.
            }
            else if (isNode) {
                let version;
                try {
                    const pkg = JSON.parse(readFileSync(join(workDir, 'package.json'), 'utf8'));
                    version = pkg.version;
                }
                catch {
                    return {
                        allow: false,
                        reason: 'Run pnpm build and build-all-targets before tagging. Could not verify build artifacts.',
                    };
                }
                if (!version) {
                    return {
                        allow: false,
                        reason: 'Cannot read version from package.json. Run pnpm build before tagging.',
                    };
                }
                const result = verifyBuildBeforeTag(workDir, version);
                if (!result.ok) {
                    return { allow: false, reason: result.reason };
                }
            }
            else {
                // Neither Rust nor Node — no known build artifacts to verify.
                return { allow: true };
            }
        }
    }
    return { allow: true };
}
/**
 * Check whether a Bash/shell command triggers any git behavioral gate.
 * Exported for direct unit testing.
 */
export function checkGitCommand(command, cwd) {
    const trimmed = command.trim();
    for (const segment of splitIntoCommandSegments(trimmed)) {
        const normalized = normalizeGitInvocation(segment);
        if (!normalized)
            continue;
        const result = runGitGatesOnInvocation(normalized, trimmed, cwd);
        if (!result.allow)
            return result;
    }
    return { allow: true };
}
//# sourceMappingURL=git-gate.js.map