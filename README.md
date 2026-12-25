<p align="center">
  <img alt="grāmatr" src="https://gramatr.com/brand/g-dark-sq.png" width="128" height="128">
</p>

# @gramatr/opencode-plugin

> Real-time intelligent context engineering, in OpenCode.

## Install in 30 seconds

Add one entry to your `opencode.json`. The plugin installs directly from
[github.com/gramatr/opencode-plugin](https://github.com/gramatr/opencode-plugin)
— a small public mirror of this package, rebuilt from this monorepo on every
release — not from npm (see [Why a git mirror, not npm](#why-a-git-mirror-not-npm)
below):

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    "github:gramatr/opencode-plugin"
  ]
}
```

That's it — no `mcp` block required. The plugin self-registers the remote
`gramatr` MCP connector (`https://api.gramatr.com/mcp`, type `remote`) the
first time OpenCode loads it, filling it in only if your config doesn't
already define a `mcp.gramatr` entry — if you've hand-written one (e.g.
pointing at a self-hosted or staging server), yours always wins and is
never overwritten.

Restart OpenCode. It will clone the plugin from that repo at startup (no
global install required) and prompt you through OAuth Device Authorization
([RFC 8628](https://datatracker.ietf.org/doc/html/rfc8628)) on first
connect — visit the short URL, paste the user code, you're in. Works in
SSH, WSL, and CI where browser redirects can't reach the client. Tokens
are stored by OpenCode's MCP client; the plugin never handles raw
credentials.

If you'd rather configure the MCP connector explicitly (self-hosted server,
staging endpoint, etc.), add your own `mcp.gramatr` block and the plugin
will leave it alone:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "gramatr": {
      "type": "remote",
      "url": "https://your-self-hosted-gramatr.example.com/mcp",
      "enabled": true
    }
  },
  "plugins": [
    "github:gramatr/opencode-plugin"
  ]
}
```

If you don't have a grāmatr account yet, sign up at
[gramatr.com](https://gramatr.com).

### OAuth or API key

The zero-config install above gets you OAuth Device Authorization by
default — no secret to manage, and the credential OpenCode's MCP client
stores is short-lived and auto-refreshed.

Prefer a static API key instead (service accounts, containers, CI runners
— anywhere an interactive device-flow prompt can't run)? Generate one at
[app.gramatr.com/dashboard/api-keys](https://app.gramatr.com/dashboard/api-keys)
and set it in the environment OpenCode itself runs in:

```bash
export GRAMATR_API_KEY=<your-api-key-from-the-dashboard>
```

The plugin's self-registration checks `GRAMATR_API_KEY` (falling back to
the legacy `GRAMATR_TOKEN` alias) before defaulting to the OAuth device
flow — when set, it fills the `mcp.gramatr` slot with a static
`Authorization` header and `oauth: false` instead, so OpenCode never also
attempts its own OAuth auto-detection on top of the static key. This only
applies when filling the gap: a hand-written `mcp.gramatr` block (the
previous section) always wins regardless of this env var.

### Why a git mirror, not npm

The npm publish step for this package was silently failing for months (CI
reported green while the registry sat 11+ versions stale) and, separately,
`gramatr/gramatr` — the source of truth for this plugin — is a private repo,
so npm was never the right distribution model for it anyway: a published
npm package can't point install instructions at private source without
leaking repo structure or requiring consumers to have monorepo access just
to resolve a public dependency.

`gramatr/opencode-plugin` solves this the same way
[`gramatr/claude-plugin`](https://github.com/gramatr/claude-plugin) does for
Claude Code: a small, public, hermetic mirror containing only this package's
built output (`dist/`, `package.json`, `README.md`, `LICENSE`), regenerated
by this monorepo's release pipeline on every version tag. The monorepo
remains the only place to open a PR against this plugin's source — the
mirror is read-only, download-only.

## What this gets you

- **Cheaper, faster prompts.** A multi-head classification pipeline pre-routes
  each request and replaces the tens-of-thousands-token system prompt you'd
  otherwise hand-maintain. The effect compounds the longer you work.
- **Consistent behavior across sessions.** The same contract — directives plus
  quality gates — runs on every prompt, so your AI acts the same on session
  200 as on session 1.
- **Continuity across tools.** A session you start in OpenCode resumes
  cleanly in Claude Code, Cursor, or the web — the handoff is persisted by
  the same backend.
- **Auditable safety rails.** Per-prompt hard gates (e.g. `git push --force`
  to `main` is blocked locally before the tool runs).

## What this package is

`@gramatr/opencode-plugin` is a lifecycle plugin for [OpenCode](https://opencode.ai).
It maps OpenCode's plugin events (`session.created`, `message.updated`,
`tool.execute.before`, `session.idle`, `session.compacted`) to grāmatr
hooks — pre-classifying every prompt through the remote MCP server at
`api.gramatr.com/mcp`, restoring session continuity on start, and
enforcing git-gate hard rules before destructive shell commands run. The
same intelligent context engineering layer used across Claude Code,
ChatGPT, Cursor, Codex, and Gemini.

## How it works

```
OpenCode
   │
   ├── plugin: @gramatr/opencode-plugin  ──┐
   │                                       │ lifecycle events
   │                                       │ (session.created, message.updated, …)
   │                                       ▼
   └── mcp.gramatr (remote, OAuth) ──► api.gramatr.com/mcp
                                       (route_request, load_handoff,
                                        save_reflection, …)
```

The plugin is a thin connector: every grāmatr hook is invoked against the
already-connected remote MCP server declared in the `mcp` block — there is
no local binary, no `execSync`, no shell-out. Route_request/session-continuity
guidance is injected by mutating the in-flight prompt's own text directly
(`session.hook('prompt', ...)`), not by sending a separate message.

When OpenCode's plugin API exposes a typed `client.callTool()`, the
connector will switch to direct MCP tool invocation and drop the
prompt-mutation path.

### OpenCode V1 vs V2

This package targets **OpenCode V2** (`@opencode/cli`, published from
[anomalyco/opencode](https://github.com/anomalyco/opencode)) — the current
upgrade path OpenCode's own CLI prompts users toward. V2 plugins use a
different architecture (`@opencode/plugin`'s `{id, setup}` shape) than V1's
`opencode-ai` (`(input) => Promise<Hooks>`); the two are not compatible from
one entry point. The retired V1 implementation is kept at
[`src/index.v1.ts`](./src/index.v1.ts) for reference — it is not built into
the published `dist/index.js`. If you're still on OpenCode V1, that file is
your starting point to restore V1 support (see gramatr/gramatr#7580/#7583
for how it was fixed).

## Requirements

- OpenCode V2 (`@opencode/cli` ≥ 2.0.0) — see note above for V1
- Node.js ≥ 22
- Network access to `https://api.gramatr.com/mcp`

## Links

- Docs: [gramatr.com/docs](https://gramatr.com/docs)
- OpenCode plugin reference: [opencode.ai/docs/plugins](https://opencode.ai/docs/plugins/)
- Source manifest: [`contracts/mcp/opencode-plugin-manifest.yaml`](https://github.com/gramatr/gramatr/blob/main/contracts/mcp/opencode-plugin-manifest.yaml)
- Privacy: [gramatr.com/privacy](https://gramatr.com/privacy/)
- Terms: [gramatr.com/terms](https://gramatr.com/terms/)
- Support: [support@gramatr.com](mailto:support@gramatr.com)

## License

See [LICENSE](LICENSE) in this package.
