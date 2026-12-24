/**
 * shell-command-parser.ts — a small, total shell-word tokenizer for PreToolUse
 * hooks that must reason about *commands*, not substrings.
 *
 * `parseShellCommands(source)` returns every simple command found in a Bash
 * string as a list of words (quotes and escapes resolved). It understands:
 *   - single quotes, double quotes, ANSI-C `$'...'`, backslash escapes, line
 *     continuations
 *   - separators: `;  &  &&  |  ||  |&`, newlines, and `( )` subshells
 *   - command substitution `$(...)` and `` `...` `` (also inside double quotes);
 *     substituted commands are returned as commands of their own
 *   - heredocs (`<<EOF`, `<<-EOF`, quoted delimiters) and here-strings (`<<<`):
 *     their text is recorded as the command's `inputs`, not run as commands
 *   - pipelines: a command knows which command feeds its stdin (`pipeSrc`)
 *   - `#` comments
 *
 * Text that is merely data (an `echo`/`gh`/`git commit -m` argument, a heredoc
 * body for `cat`, a single-quoted string) never appears as a command. Heredoc,
 * here-string and piped text IS analysed when the receiving command is a shell
 * that reads its script from stdin (`analyzeShell`).
 *
 * The parser never throws: unterminated quotes or substitutions are closed at
 * end of input. When nesting goes deeper than MAX_PARSE_DEPTH the remaining
 * text is not analysed and `tooDeep` is reported, so callers can fail closed.
 *
 * No external deps.
 */
export interface ParsedCommand {
    /** Words of one simple command, quotes/escapes resolved, redirections removed. */
    words: string[];
    /** Heredoc bodies and here-string words that feed this command's stdin. */
    inputs: string[];
    /** Per word: true when it contains a variable or command-substitution expansion outside single quotes. */
    expands: boolean[];
    /** The previous command of the pipeline when this one reads from a pipe. */
    pipeSrc: ParsedCommand | null;
}
/** Set when analysis stopped because nesting exceeded the supported depth. */
export interface ParseFlags {
    tooDeep: boolean;
}
export declare const MAX_PARSE_DEPTH = 8;
/**
 * Parse a Bash command string into the simple commands it would run.
 * Command substitutions are returned as separate commands. When `flags` is
 * given, `flags.tooDeep` is set if nesting exceeded the supported depth.
 */
export declare function parseShellCommands(source: string, flags?: ParseFlags): ParsedCommand[];
/**
 * Remove leading reserved words, environment assignments and wrapper commands
 * (`sudo`, `env`, `timeout 5`, `nohup`, ...), returning the words of the
 * command that actually runs. Returns [] when nothing runs.
 */
export declare function stripCommandPrefix(words: string[]): string[];
/**
 * If `words` is `bash -c "<script>"` (or sh/zsh/dash/ksh, including combined
 * flags such as `-lc`) or `eval <script...>`, return the script text to parse
 * recursively. Otherwise null.
 */
export declare function embeddedScript(words: string[]): string | null;
/**
 * True when `words` is a shell that executes a script read from its stdin:
 * `bash`, `sh -s`, `bash -`, `source /dev/stdin`, `. /dev/stdin`.
 */
export declare function readsScriptFromStdin(words: string[]): boolean;
export interface ShellAnalysis {
    /** Commands that will run, prefixes stripped, following substitutions and shell scripts. */
    commands: string[][];
    /** Per command, per word: whether the word contains an expansion (parallel to `commands`). */
    expansions: boolean[][];
    /** True when nesting exceeded the supported depth and some text was not analysed. */
    tooDeep: boolean;
}
/**
 * Flatten a Bash string into the commands that will run, following command
 * substitutions, `bash -c` / `eval` scripts, shells fed by heredoc, here-string
 * or pipe, and wrapper prefixes. Recursion is bounded; `tooDeep` reports when
 * the bound was hit so callers can fail closed.
 */
export declare function analyzeShell(source: string): ShellAnalysis;
/** Commands only; see `analyzeShell` for the depth signal. */
export declare function resolveRunnableCommands(source: string): string[][];
//# sourceMappingURL=shell-command-parser.d.ts.map