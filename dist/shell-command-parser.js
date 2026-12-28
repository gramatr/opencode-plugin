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
/** A word with a placeholder value for an embedded command substitution. */
const SUBSTITUTION_PLACEHOLDER = "$SUBST";
export const MAX_PARSE_DEPTH = 8;
/** A `$` followed by one of these starts a variable expansion (`$HOME`, `${x}`, `$1`, `$@`, `$?`). */
const EXPANSION_START = /^[A-Za-z_{0-9@*#?!$-]$/;
const ANSI_C_SIMPLE = {
    n: "\n",
    t: "\t",
    r: "\r",
    a: "\x07",
    b: "\b",
    e: "\x1b",
    E: "\x1b",
    f: "\f",
    v: "\v",
    "\\": "\\",
    "'": "'",
    '"': '"',
    "?": "?",
};
/** Read the body of an ANSI-C `$'...'` string starting just after the opening quote. */
function readAnsiC(src, start) {
    let pos = start;
    let text = "";
    while (pos < src.length && src[pos] !== "'") {
        const c = src[pos];
        if (c !== "\\" || pos + 1 >= src.length) {
            text += c;
            pos++;
            continue;
        }
        const e = src[pos + 1];
        if (e in ANSI_C_SIMPLE) {
            text += ANSI_C_SIMPLE[e];
            pos += 2;
        }
        else if (e === "x" || e === "u" || e === "U") {
            const max = e === "x" ? 2 : e === "u" ? 4 : 8;
            const m = new RegExp(`^[0-9a-fA-F]{1,${max}}`).exec(src.slice(pos + 2, pos + 2 + max));
            if (m) {
                const cp = Number.parseInt(m[0], 16);
                text += cp <= 0x10ffff ? String.fromCodePoint(cp) : "";
                pos += 2 + m[0].length;
            }
            else {
                text += c + e;
                pos += 2;
            }
        }
        else if (e >= "0" && e <= "7") {
            const m = /^[0-7]{1,3}/.exec(src.slice(pos + 1, pos + 4));
            const digits = m ? m[0] : e;
            text += String.fromCharCode(Number.parseInt(digits, 8) & 0xff);
            pos += 1 + digits.length;
        }
        else if (e === "c" && pos + 2 < src.length) {
            text += String.fromCharCode(src.charCodeAt(pos + 2) & 0x1f);
            pos += 3;
        }
        else {
            text += c + e;
            pos += 2;
        }
    }
    return { text, end: Math.min(pos + 1, src.length) };
}
/** A bare redirection operator such as `>`, `2>`, `>>`, `<`, `&>`, `<<<`: its target is the next word. */
const REDIRECT_OPERATOR_ONLY = /^(\d*|&)(>>?|<{1,3}|>&|<&)$/;
const HERE_STRING = /^(?:\d*|&)<<<([\s\S]+)$/;
/**
 * Drop redirections from a command's tokens, recording here-string text in
 * `inputs`. A redirection is an UNQUOTED operator (token.op), including one
 * glued to the word before it or to its own target (`--force>/dev/null`); a
 * quoted `">"` is an ordinary argument and hides nothing.
 */
function finalizeWords(toks, inputs) {
    const words = [];
    const expands = [];
    for (let i = 0; i < toks.length; i++) {
        const { t, op, x } = toks[i];
        if (op) {
            if (t === "<<")
                continue; // heredoc marker; the delimiter was consumed by the parser
            if (t === "<<<") {
                const next = toks[i + 1];
                if (next)
                    inputs.push(next.t);
                i++;
                continue;
            }
            const here = HERE_STRING.exec(t);
            if (here) {
                inputs.push(here[1]);
                continue;
            }
            if (REDIRECT_OPERATOR_ONLY.test(t))
                i++; // drop the separate target word too
            continue;
        }
        words.push(t);
        expands.push(x);
    }
    return { words, expands };
}
/**
 * Parse one command list. When `closer` is set the list ends at the matching
 * unquoted `)` (for `$(`) or `` ` `` (for backticks); otherwise at end of input.
 */
function parseList(state, closer, depth) {
    const { src } = state;
    let toks = [];
    let word = "";
    let inWord = false;
    let wordQuoted = false;
    let wordOp = false;
    let wordExpands = false;
    let inputs = [];
    let pendingHeredocs = [];
    let lastCmd = null;
    let pipePending = false;
    // Appending through one helper tracks the last char without reading `word` back:
    // reading a long concatenated string (charCodeAt/endsWith) flattens it every time.
    let lastCode = Number.NaN;
    const append = (text) => {
        if (text.length === 0)
            return;
        word += text;
        lastCode = text.charCodeAt(text.length - 1);
    };
    const endWord = () => {
        if (inWord)
            toks.push({ t: word, q: wordQuoted, op: wordOp, x: wordExpands });
        word = "";
        lastCode = Number.NaN;
        inWord = false;
        wordQuoted = false;
        wordOp = false;
        wordExpands = false;
    };
    const endCommand = () => {
        endWord();
        if (toks.length > 0) {
            const fin = finalizeWords(toks, inputs);
            const cmd = {
                words: fin.words,
                inputs,
                expands: fin.expands,
                pipeSrc: pipePending ? lastCmd : null,
            };
            pipePending = false;
            if (cmd.words.length > 0) {
                state.commands.push(cmd);
                lastCmd = cmd;
            }
            inputs = [];
        }
        toks = [];
    };
    const nested = (nestedCloser) => {
        if (depth >= MAX_PARSE_DEPTH) {
            // Too deep to analyze; report it so the caller can fail closed, and
            // consume the rest so parsing terminates.
            state.flags.tooDeep = true;
            state.pos = src.length;
            return;
        }
        parseList(state, nestedCloser, depth + 1);
    };
    /** Begin (or continue) an unquoted redirection operator word; a short numeric fd prefix joins it. */
    const startOp = () => {
        if (inWord && !wordOp && !(word.length <= 3 && !wordQuoted && /^\d+$/.test(word)))
            endWord();
        inWord = true;
        wordOp = true;
    };
    const skipHeredocBodies = () => {
        for (const hd of pendingHeredocs) {
            const lines = [];
            while (state.pos < src.length) {
                let lineEnd = src.indexOf("\n", state.pos);
                if (lineEnd === -1)
                    lineEnd = src.length;
                let line = src.slice(state.pos, lineEnd);
                state.pos = Math.min(lineEnd + 1, src.length);
                if (hd.stripTabs)
                    line = line.replace(/^\t+/, "");
                if (line === hd.delimiter)
                    break;
                lines.push(line);
            }
            hd.sink.push(lines.join("\n"));
        }
        pendingHeredocs = [];
    };
    const readHeredocDelimiter = (stripTabs) => {
        while (src[state.pos] === " " || src[state.pos] === "\t")
            state.pos++;
        let delimiter = "";
        while (state.pos < src.length && !/[\s;&|()<>]/.test(src[state.pos])) {
            const c = src[state.pos];
            if (c === "'" || c === '"') {
                const end = src.indexOf(c, state.pos + 1);
                const stop = end === -1 ? src.length : end;
                delimiter += src.slice(state.pos + 1, stop);
                state.pos = Math.min(stop + 1, src.length);
            }
            else if (c === "\\" && state.pos + 1 < src.length) {
                delimiter += src[state.pos + 1];
                state.pos += 2;
            }
            else {
                delimiter += c;
                state.pos++;
            }
        }
        pendingHeredocs.push({ delimiter, stripTabs, sink: inputs });
    };
    while (state.pos < src.length) {
        const c = src[state.pos];
        if (closer !== null && c === closer) {
            state.pos++;
            endCommand();
            return;
        }
        switch (c) {
            case " ":
            case "\t":
            case "\r":
                endWord();
                state.pos++;
                break;
            case "\n":
                endCommand();
                state.pos++;
                skipHeredocBodies();
                break;
            case "&": {
                if (src[state.pos + 1] === ">") {
                    startOp(); // `&>file`
                    append(c);
                    state.pos++;
                    break;
                }
                if (inWord && wordOp && (lastCode === 60 || lastCode === 62)) {
                    append(c); // `>&2`, `2>&1`
                    state.pos++;
                    break;
                }
                endCommand();
                pipePending = false;
                state.pos++;
                break;
            }
            case "|":
                endCommand();
                state.pos++;
                if (src[state.pos] === "|") {
                    state.pos++;
                    pipePending = false;
                }
                else {
                    if (src[state.pos] === "&")
                        state.pos++; // `|&`
                    pipePending = true;
                }
                break;
            case ";":
                endCommand();
                pipePending = false;
                state.pos++;
                break;
            case "(":
            case ")":
                endCommand();
                state.pos++;
                break;
            case "#":
                if (inWord) {
                    append(c);
                    state.pos++;
                }
                else {
                    while (state.pos < src.length && src[state.pos] !== "\n")
                        state.pos++;
                }
                break;
            case "\\": {
                const next = src[state.pos + 1];
                if (next === undefined) {
                    state.pos++;
                }
                else if (next === "\n") {
                    state.pos += 2; // line continuation
                }
                else {
                    append(next);
                    inWord = true;
                    wordQuoted = true;
                    state.pos += 2;
                }
                break;
            }
            case "'": {
                const end = src.indexOf("'", state.pos + 1);
                const stop = end === -1 ? src.length : end;
                append(src.slice(state.pos + 1, stop));
                inWord = true;
                wordQuoted = true;
                state.pos = Math.min(stop + 1, src.length);
                break;
            }
            case '"': {
                inWord = true;
                wordQuoted = true;
                state.pos++;
                while (state.pos < src.length && src[state.pos] !== '"') {
                    const d = src[state.pos];
                    if (d === "\\") {
                        const next = src[state.pos + 1];
                        if (next === undefined) {
                            state.pos++;
                        }
                        else if (next === "\n") {
                            state.pos += 2;
                        }
                        else if (next === "$" || next === "`" || next === '"' || next === "\\") {
                            append(next);
                            state.pos += 2;
                        }
                        else {
                            append(d);
                            state.pos++;
                        }
                    }
                    else if (d === "$" && src[state.pos + 1] === "(") {
                        state.pos += 2;
                        append(SUBSTITUTION_PLACEHOLDER);
                        wordExpands = true;
                        nested(")");
                    }
                    else if (d === "`") {
                        state.pos++;
                        append(SUBSTITUTION_PLACEHOLDER);
                        wordExpands = true;
                        nested("`");
                    }
                    else {
                        if (d === "$" && EXPANSION_START.test(src[state.pos + 1] ?? ""))
                            wordExpands = true;
                        append(d);
                        state.pos++;
                    }
                }
                state.pos = Math.min(state.pos + 1, src.length); // closing quote
                break;
            }
            case "$":
                if (src[state.pos + 1] === "(") {
                    state.pos += 2;
                    append(SUBSTITUTION_PLACEHOLDER);
                    inWord = true;
                    wordExpands = true;
                    nested(")");
                }
                else if (src[state.pos + 1] === "'") {
                    const ansi = readAnsiC(src, state.pos + 2);
                    append(ansi.text);
                    inWord = true;
                    wordQuoted = true;
                    state.pos = ansi.end;
                }
                else if (src[state.pos + 1] === '"') {
                    state.pos++; // locale-quoted `$"..."`: the `$` is not part of the word
                }
                else {
                    if (EXPANSION_START.test(src[state.pos + 1] ?? ""))
                        wordExpands = true;
                    append(c);
                    inWord = true;
                    state.pos++;
                }
                break;
            case "`":
                state.pos++;
                append(SUBSTITUTION_PLACEHOLDER);
                inWord = true;
                wordExpands = true;
                nested("`");
                break;
            case "<":
                if (src[state.pos + 1] === "<" &&
                    src[state.pos + 2] !== "<" &&
                    !(inWord && lastCode === 60)) {
                    endWord();
                    toks.push({ t: "<<", q: false, op: true, x: false });
                    state.pos += 2;
                    const stripTabs = src[state.pos] === "-";
                    if (stripTabs)
                        state.pos++;
                    readHeredocDelimiter(stripTabs);
                }
                else {
                    startOp();
                    append(c);
                    state.pos++;
                }
                break;
            case ">":
                startOp();
                append(c);
                state.pos++;
                break;
            default:
                append(c);
                inWord = true;
                state.pos++;
        }
    }
    endCommand();
}
/**
 * Parse a Bash command string into the simple commands it would run.
 * Command substitutions are returned as separate commands. When `flags` is
 * given, `flags.tooDeep` is set if nesting exceeded the supported depth.
 */
export function parseShellCommands(source, flags = { tooDeep: false }) {
    const state = { src: source, pos: 0, commands: [], flags };
    parseList(state, null, 0);
    return state.commands;
}
// ── Command-prefix normalisation ──
const RESERVED_PREFIX_WORDS = new Set([
    "{",
    "}",
    "!",
    "if",
    "then",
    "else",
    "elif",
    "fi",
    "do",
    "done",
    "while",
    "until",
    "coproc",
]);
const ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
const wrapper = (optsWithArg = [], positionals = 0) => ({
    optsWithArg: new Set(optsWithArg),
    positionals,
});
/** Wrapper commands that run their remaining words as a command. */
const WRAPPERS = {
    sudo: wrapper(["-u", "-g", "-h", "-p", "-C", "-D", "-R", "-T", "-U"]),
    doas: wrapper(["-u", "-C"]),
    env: wrapper(["-u", "-C", "-S"]),
    command: wrapper(),
    builtin: wrapper(),
    exec: wrapper(["-a"]),
    nohup: wrapper(),
    nice: wrapper(["-n"]),
    ionice: wrapper(["-c", "-n", "-p", "-P", "-u"]),
    setsid: wrapper(),
    stdbuf: wrapper(["-i", "-o", "-e"]),
    time: wrapper(["-f", "-o", "--format", "--output"]),
    timeout: wrapper(["-s", "-k", "--signal", "--kill-after"], 1),
    watch: wrapper(["-n", "--interval", "-d"]),
};
const SHELLS = new Set(["bash", "sh", "zsh", "dash", "ksh"]);
function basename(word) {
    const idx = word.lastIndexOf("/");
    return idx === -1 ? word : word.slice(idx + 1);
}
/**
 * Remove leading reserved words, environment assignments and wrapper commands
 * (`sudo`, `env`, `timeout 5`, `nohup`, ...), returning the words of the
 * command that actually runs. Returns [] when nothing runs.
 */
export function stripCommandPrefix(words) {
    let i = 0;
    for (;;) {
        const first = words[i];
        if (first === undefined)
            return [];
        if (RESERVED_PREFIX_WORDS.has(first) || ENV_ASSIGNMENT.test(first)) {
            i++;
            continue;
        }
        const spec = WRAPPERS[basename(first)];
        if (spec === undefined)
            return words.slice(i);
        i++;
        while (i < words.length) {
            const w = words[i];
            if (ENV_ASSIGNMENT.test(w)) {
                i++;
            }
            else if (w === "--") {
                i++;
                break;
            }
            else if (w.startsWith("-") && w.length > 1) {
                i++;
                if (spec.optsWithArg.has(w))
                    i++;
            }
            else {
                break;
            }
        }
        i += spec.positionals;
    }
}
/** Shell options that take a value as the next word. */
const SHELL_OPTS_WITH_VALUE = new Set(["-o", "+o", "-O", "+O", "--rcfile", "--init-file"]);
/**
 * If `words` is `bash -c "<script>"` (or sh/zsh/dash/ksh, including combined
 * flags such as `-lc`) or `eval <script...>`, return the script text to parse
 * recursively. Otherwise null.
 */
export function embeddedScript(words) {
    const cmd = basename(words[0] ?? "");
    if (cmd === "eval")
        return words.slice(1).join(" ");
    if (!SHELLS.has(cmd))
        return null;
    for (let i = 1; i < words.length; i++) {
        const w = words[i];
        if (w === "--")
            return null;
        if (SHELL_OPTS_WITH_VALUE.has(w)) {
            i++;
            continue;
        }
        if (/^-[A-Za-z]*c[A-Za-z]*$/.test(w))
            return words[i + 1] ?? "";
        if (!w.startsWith("-") && !w.startsWith("+"))
            return null;
    }
    return null;
}
const STDIN_PATHS = new Set(["/dev/stdin", "/dev/fd/0", "/proc/self/fd/0"]);
/**
 * True when `words` is a shell that executes a script read from its stdin:
 * `bash`, `sh -s`, `bash -`, `source /dev/stdin`, `. /dev/stdin`.
 */
export function readsScriptFromStdin(words) {
    const cmd = basename(words[0] ?? "");
    const rest = words.slice(1);
    if (cmd === "source" || cmd === ".")
        return rest.some((w) => STDIN_PATHS.has(w));
    if (!SHELLS.has(cmd))
        return false;
    if (embeddedScript(words) !== null)
        return false; // -c: stdin is data for the script
    const operands = [];
    let explicitStdin = false;
    for (let i = 0; i < rest.length; i++) {
        const w = rest[i];
        if (SHELL_OPTS_WITH_VALUE.has(w)) {
            i++;
        }
        else if (w === "-" || /^-[A-Za-z]*s[A-Za-z]*$/.test(w) || STDIN_PATHS.has(w)) {
            explicitStdin = true;
        }
        else if (!w.startsWith("-") && !w.startsWith("+")) {
            operands.push(w);
        }
    }
    return explicitStdin || operands.length === 0;
}
/** Text a pipeline would feed into `cmd`: upstream heredoc/here-string input and echo/printf output. */
function pipedText(cmd) {
    const out = [];
    let c = cmd.pipeSrc;
    for (let guard = 0; c !== null && guard < 1000; guard++) {
        out.push(...c.inputs);
        const run = stripCommandPrefix(c.words);
        const name = basename(run[0] ?? "");
        if (name === "echo" || name === "printf") {
            const args = run.slice(1).filter((w) => !/^-[neE]+$/.test(w));
            out.push(args.join(" ").replace(/\\n/g, "\n"));
        }
        c = c.pipeSrc;
    }
    return out;
}
function collect(source, depth, acc) {
    const flags = { tooDeep: false };
    const parsed = parseShellCommands(source, flags);
    if (flags.tooDeep)
        acc.tooDeep = true;
    for (const cmd of parsed) {
        const runnable = stripCommandPrefix(cmd.words);
        if (runnable.length === 0)
            continue;
        acc.commands.push(runnable);
        acc.expansions.push(cmd.expands.slice(cmd.words.length - runnable.length));
        let scripts = [];
        const embedded = embeddedScript(runnable);
        if (embedded !== null)
            scripts = [embedded];
        else if (readsScriptFromStdin(runnable))
            scripts = [...cmd.inputs, ...pipedText(cmd)];
        for (const script of scripts) {
            if (depth >= MAX_PARSE_DEPTH)
                acc.tooDeep = true;
            else
                collect(script, depth + 1, acc);
        }
    }
}
/**
 * Flatten a Bash string into the commands that will run, following command
 * substitutions, `bash -c` / `eval` scripts, shells fed by heredoc, here-string
 * or pipe, and wrapper prefixes. Recursion is bounded; `tooDeep` reports when
 * the bound was hit so callers can fail closed.
 */
export function analyzeShell(source) {
    const acc = { commands: [], expansions: [], tooDeep: false };
    collect(source, 0, acc);
    return acc;
}
/** Commands only; see `analyzeShell` for the depth signal. */
export function resolveRunnableCommands(source) {
    return analyzeShell(source).commands;
}
//# sourceMappingURL=shell-command-parser.js.map