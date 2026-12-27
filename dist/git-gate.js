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
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { analyzeShell } from './shell-command-parser.js';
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
const ALLOW = { allow: true };
/** Git global options that take their value as a SEPARATE token (`-C <dir>`, not `-C<dir>`). */
const GIT_GLOBAL_FLAGS_WITH_SEPARATE_ARG = new Set([
    "-C",
    "-c",
    "--git-dir",
    "--work-tree",
    "--namespace",
    "--super-prefix",
    "--exec-path",
    "--config-env",
    "--attr-source",
]);
/**
 * If `words` is a git invocation, return its subcommand and the arguments
 * after it (global options such as `-C dir` / `-c k=v` are skipped). Returns
 * null for a non-git command or a bare `git` with no subcommand.
 */
function parseGitInvocation(words) {
    const first = words[0];
    if (first === undefined)
        return null;
    const slash = first.lastIndexOf("/");
    if ((slash === -1 ? first : first.slice(slash + 1)) !== "git")
        return null;
    let i = 1;
    while (i < words.length && words[i].startsWith("-") && words[i] !== "-") {
        i += GIT_GLOBAL_FLAGS_WITH_SEPARATE_ARG.has(words[i]) ? 2 : 1;
    }
    if (i >= words.length)
        return null;
    return { subcommand: words[i], args: words.slice(i + 1), subIndex: i };
}
function scanArgs(args, spec = {}) {
    const long = [];
    const short = new Set();
    const positionals = [];
    let afterDoubleDash = false;
    let skipNext = false;
    for (const arg of args) {
        if (skipNext) {
            skipNext = false;
            continue;
        }
        if (afterDoubleDash) {
            positionals.push(arg);
            continue;
        }
        if (arg === "--") {
            afterDoubleDash = true;
            continue;
        }
        if (arg.startsWith("--")) {
            const eq = arg.indexOf("=");
            const name = eq === -1 ? arg : arg.slice(0, eq);
            long.push(name);
            if (eq === -1 && spec.longWithValue?.includes(name))
                skipNext = true;
            continue;
        }
        if (arg.startsWith("-") && arg.length > 1) {
            for (let i = 1; i < arg.length; i++) {
                const letter = arg[i];
                short.add(letter);
                if (spec.shortWithValue?.includes(letter)) {
                    if (i === arg.length - 1)
                        skipNext = true;
                    break;
                }
            }
            continue;
        }
        positionals.push(arg);
    }
    return { long, short, positionals };
}
/**
 * True when a long option equal to, or an unambiguous abbreviation (at least
 * `minLength` characters) of, `full` was given. Git accepts abbreviated long
 * options, so `--forc` is `--force`.
 */
function hasLong(scanned, full, minLength = full.length) {
    return scanned.long.some((name) => name.length >= minLength && full.startsWith(name));
}
// ── Messages ──
function blocked(detail, allowedInstead, fullCommand) {
    return {
        allow: false,
        reason: `Destructive git command blocked by the gramatr git gate: ${detail} ` +
            `${allowedInstead} ` +
            "If the operation is really needed, ask the user to confirm it; they can run the command " +
            `directly by typing \`! ${fullCommand}\` in the prompt.`,
    };
}
// ── Rules ──
const WHOLE_TREE_PATHSPEC = /^(\.\/*|:\/\.?|:\(top\)\.?)$/;
function isProtectedBranchRef(ref) {
    // Exact refs only: `feature/main` and `release/master` are ordinary branches.
    return (ref === "main" ||
        ref === "master" ||
        ref === "refs/heads/main" ||
        ref === "refs/heads/master");
}
function checkReset(args, full) {
    if (args.some((a) => /^--ha(r(d)?)?$/.test(a))) {
        return blocked("git reset --hard discards uncommitted changes and moves the branch.", "Allowed instead: `git reset --soft`, `git reset --mixed`, `git stash`, or `git restore <path>`.", full);
    }
    return ALLOW;
}
function checkPush(args, full) {
    const scanned = scanArgs(args, {
        longWithValue: ["--push-option", "--receive-pack", "--exec", "--repo"],
        shortWithValue: ["o"],
    });
    // #7216 — protected-branch detection is token-exact, never a substring match:
    // `feature/fix-main-bug` and `release/master-cutover` are ordinary branches.
    // For a `local:remote` refspec only the REMOTE side names what is updated.
    const pushesToProtected = scanned.positionals.some((tok) => {
        const ref = tok.startsWith("+") ? tok.slice(1) : tok;
        const colon = ref.indexOf(":");
        return isProtectedBranchRef(colon === -1 ? ref : ref.slice(colon + 1));
    });
    if (pushesToProtected) {
        return {
            allow: false,
            reason: "Use a PR to push to main. Direct pushes to main/master are not allowed. " +
                "If this is confirmed deliberate, run the command directly by typing `! " +
                full +
                "` in the prompt.",
        };
    }
    const forced = scanned.short.has("f") ||
        hasLong(scanned, "--force-with-lease", "--for".length) ||
        scanned.positionals.some((p) => p.startsWith("+"));
    if (forced) {
        return blocked("force-pushing (--force, -f, --force-with-lease, or a +refspec) rewrites history on the remote.", "A normal `git push origin <branch>` or `git push -u origin <branch>` is allowed.", full);
    }
    return ALLOW;
}
function checkClean(args, full) {
    const scanned = scanArgs(args, { shortWithValue: ["e"] });
    const force = scanned.short.has("f") || hasLong(scanned, "--force");
    const dryRun = scanned.short.has("n") || hasLong(scanned, "--dry-run", "--dry".length);
    const interactive = scanned.short.has("i") || hasLong(scanned, "--interactive");
    if (force && !dryRun && !interactive) {
        return blocked("git clean with force permanently deletes untracked files.", "Allowed instead: `git clean -n` (dry run) to list what would be removed, or remove specific files by path.", full);
    }
    return ALLOW;
}
function checkBranch(args, full) {
    const scanned = scanArgs(args);
    const forceDelete = scanned.short.has("D") ||
        ((scanned.short.has("d") || hasLong(scanned, "--delete", "--del".length)) &&
            (scanned.short.has("f") || hasLong(scanned, "--force")));
    if (forceDelete) {
        return blocked("git branch -D (or --delete --force) deletes a branch even when it has unmerged commits.", "Allowed instead: `git branch -d <branch>`, which refuses to delete an unmerged branch.", full);
    }
    return ALLOW;
}
const WHOLE_TREE_ALTERNATIVES = "Allowed instead: `git restore <path>` (or `git checkout -- <path>`) for specific files, " +
    "`git restore --staged .` to unstage, or `git stash` to set changes aside first.";
function checkCheckout(args, full) {
    const scanned = scanArgs(args, { shortWithValue: ["b", "B"], longWithValue: ["--orphan"] });
    if (scanned.short.has("f") || hasLong(scanned, "--force")) {
        return blocked("git checkout -f (--force) throws away local changes when switching or restoring.", "Allowed instead: `git checkout <branch>` (refuses to overwrite local changes), `git stash` to set changes aside first, or `git restore <path>` for specific files.", full);
    }
    const interactive = scanned.short.has("p") || hasLong(scanned, "--patch");
    if (!interactive && scanned.positionals.some((p) => WHOLE_TREE_PATHSPEC.test(p))) {
        return blocked("git checkout of `.` overwrites every uncommitted change in the working tree.", WHOLE_TREE_ALTERNATIVES, full);
    }
    return ALLOW;
}
function checkRestore(args, full) {
    const scanned = scanArgs(args, {
        shortWithValue: ["s"],
        longWithValue: ["--source", "--pathspec-from-file"],
    });
    const interactive = scanned.short.has("p") || hasLong(scanned, "--patch");
    const staged = scanned.short.has("S") || hasLong(scanned, "--staged");
    const worktree = scanned.short.has("W") || hasLong(scanned, "--worktree");
    // `git restore` writes the working tree by default; `--staged` alone only unstages.
    const touchesWorktree = worktree || !staged;
    if (!interactive &&
        touchesWorktree &&
        scanned.positionals.some((p) => WHOLE_TREE_PATHSPEC.test(p))) {
        return blocked("git restore of `.` overwrites every uncommitted change in the working tree.", WHOLE_TREE_ALTERNATIVES, full);
    }
    return ALLOW;
}
// Read-only tag-inspection forms (-l/--list, -v/--verify, -n, --contains,
// --points-at) are never gated — only tag *creation* triggers the build gate.
// Exact-token match only — must never match as a prefix of another flag
// (e.g. must not swallow -f/--force, a real tag-creation flag).
const TAG_READ_ONLY_FLAG = /^(-l|--list|-v|--verify|-n|--contains|--points-at)$/;
function checkTag(tagArgs, cwd) {
    // Read-only iff every dash-prefixed token is one of the recognized
    // read-only flags (bare values like tag names/SHAs are fine alongside
    // them) AND at least one such flag is actually present — a bare
    // `git tag v1.0.0` has no flags at all and must fall through to the
    // creation-gate logic below, not be misread as "read-only by default".
    const hasOnlyReadOnlyFlags = tagArgs.every((arg) => TAG_READ_ONLY_FLAG.test(arg) || !arg.startsWith("-"));
    const hasReadOnlyFlag = tagArgs.some((arg) => TAG_READ_ONLY_FLAG.test(arg));
    if (hasOnlyReadOnlyFlags && hasReadOnlyFlag)
        return ALLOW;
    // Require binaries built for the current version (Node/pnpm only).
    // Rust projects build on CI via tag push — no local artifact check needed.
    const workDir = cwd || process.cwd();
    const isRust = existsSync(join(workDir, "Cargo.toml"));
    const isNode = !isRust && existsSync(join(workDir, "package.json"));
    if (isRust) {
        // Rust: existing skip behavior, unchanged.
        return ALLOW;
    }
    if (!isNode) {
        // Neither Rust nor Node — no known build artifacts to verify.
        return ALLOW;
    }
    let version;
    try {
        const pkg = JSON.parse(readFileSync(join(workDir, "package.json"), "utf8"));
        version = pkg.version;
    }
    catch {
        return {
            allow: false,
            reason: "Run pnpm build and build-all-targets before tagging. Could not verify build artifacts.",
        };
    }
    if (!version) {
        return {
            allow: false,
            reason: "Cannot read version from package.json. Run pnpm build before tagging.",
        };
    }
    const result = verifyBuildBeforeTag(workDir, version);
    return result.ok ? ALLOW : { allow: false, reason: result.reason };
}
/** The gates, run against one already-parsed git invocation. */
function runGitGatesOnInvocation(git, fullCommandForMessage, cwd) {
    switch (git.subcommand) {
        case "reset":
            return checkReset(git.args, fullCommandForMessage);
        case "push":
            return checkPush(git.args, fullCommandForMessage);
        case "clean":
            return checkClean(git.args, fullCommandForMessage);
        case "branch":
            return checkBranch(git.args, fullCommandForMessage);
        case "checkout":
            return checkCheckout(git.args, fullCommandForMessage);
        case "restore":
            return checkRestore(git.args, fullCommandForMessage);
        case "tag":
            return checkTag(git.args, cwd);
        default:
            return ALLOW;
    }
}
/** A leading expansion followed by a dash (`${E}-f`, `$X-f`): the expansion may be empty. */
const EXPANSION_THEN_DASH = /^(?:\$\{[^}]*\}|\$[A-Za-z_][A-Za-z0-9_]*|\$SUBST)+-/;
/**
 * The git subcommand word, or an option name, that contains an expansion
 * (`git ${E}push -f`, `git push --for${E}ce`). The gate reads those words to
 * decide what the command does, so an expansion there cannot be judged.
 * Expansions in VALUES (`git push origin "$BRANCH"`, `--author="$A"`) are fine.
 * Returns the offending word, or null.
 */
function findUnresolvedExpansion(words, expands, subIndex) {
    if (expands[subIndex])
        return words[subIndex];
    for (let i = subIndex + 1; i < words.length; i++) {
        if (!expands[i])
            continue;
        const name = words[i].split("=")[0];
        if (name.includes("$") && (name.startsWith("-") || EXPANSION_THEN_DASH.test(name)))
            return words[i];
    }
    return null;
}
/**
 * Check whether a Bash command triggers any git behavioral gate.
 * Exported for direct unit testing.
 */
export function checkGitCommand(command, cwd) {
    const trimmed = command.trim();
    const analysis = analyzeShell(trimmed);
    for (const [index, words] of analysis.commands.entries()) {
        const git = parseGitInvocation(words);
        if (!git)
            continue;
        const unresolved = findUnresolvedExpansion(words, analysis.expansions[index] ?? [], git.subIndex);
        if (unresolved !== null) {
            return {
                allow: false,
                reason: "The gramatr git gate cannot tell what `" + unresolved + "` expands to, and it decides " +
                    "which git subcommand or option this is. Write the subcommand and options out literally " +
                    "(variables are fine for values such as branch names), or ask the user to run it directly " +
                    "by typing `! " + trimmed + "` in the prompt.",
            };
        }
        const result = runGitGatesOnInvocation(git, trimmed, cwd);
        if (!result.allow)
            return result;
    }
    // Fail closed: text nested deeper than the parser follows was not analysed,
    // so if it mentions git the gate cannot vouch for it.
    if (analysis.tooDeep && /git/i.test(trimmed)) {
        return {
            allow: false,
            reason: "The gramatr git gate could not check this command because it is too deeply nested " +
                "(command substitutions or shell -c scripts inside one another). Please split it into separate " +
                "commands and run them one at a time; if it is really needed as written, ask the user to " +
                "run it directly by typing `! " + trimmed + "` in the prompt.",
        };
    }
    return ALLOW;
}
//# sourceMappingURL=git-gate.js.map