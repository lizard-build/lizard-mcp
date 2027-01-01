# Lizard MCP

An MCP server that lets ChatGPT, Claude and other MCP clients deploy and manage apps, run code in Lizard Sandboxes and work with Lizard Git repositories on [Lizard (lizard.build)](https://lizard.build).

Connect it once, then ask your assistant to ship a service, read logs, set secrets, scale replicas, attach a domain, run a script in a sandbox or open a pull request — in plain words.

## Connect a client

The server speaks Streamable HTTP at `POST /mcp`, and stdio for clients that
spawn a local process instead ([below](#run-it-over-stdio)). A hosted instance
runs at:

```
https://lizard.build/mcp
```

Every request carries a bearer token. A client that speaks OAuth gets one
itself — the server advertises where, so there is nothing to paste. Clients
that only send headers use a `liz_` API key instead:

```bash
lizard keys create my-mcp-key
```

The dashboard creates the same thing under **Sandboxes → Get started → New API
key**. Either way the key is shown once.

### Claude Code

```bash
claude mcp add --transport http lizard https://lizard.build/mcp
```

Claude Code runs the OAuth flow on first use. To skip it and use a key:

```bash
claude mcp add --transport http lizard https://lizard.build/mcp \
  --header "Authorization: Bearer liz_your_key"
```

To get the server and its usage guide together, install the plugin from
[`plugins/lizard`](plugins/lizard):

```
/plugin install lizard-build --marketplace lizard-build/lizard-mcp
```

### Cline

Follow [the Cline installation guide](llms-install.md) to connect the hosted
server with a bearer token. Use Cline's `streamableHttp` transport, keep tool
approval on, then check the connection with `whoami`. No local build is needed.

### Cursor and other clients configured by JSON

```json
{
  "mcpServers": {
    "lizard": {
      "url": "https://lizard.build/mcp",
      "headers": { "Authorization": "Bearer liz_your_key" }
    }
  }
}
```

### ChatGPT

ChatGPT connects to a URL and runs OAuth itself — no key to paste. It needs
developer mode and a registered connection; see
[Publishing to Codex / ChatGPT](#publishing-to-codex--chatgpt) below.

### Against a local server

Run it as described in the next section, then use `http://localhost:3000/mcp`
in place of the hosted URL.

### Check the connection

```bash
curl -sS -X POST https://lizard.build/mcp \
  -H "Authorization: Bearer liz_your_key" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

Without a token the same call returns `401` and a `WWW-Authenticate` header
pointing at the OAuth metadata. That is the server working, not failing.

## Run it

```bash
npm install
npm run build
npm start
```

For development with reload:

```bash
npm run dev
```

## Run it over stdio

`npm start` serves HTTP. To have a client spawn the server instead, point it at
`dist/stdio.js`:

```json
{
  "mcpServers": {
    "lizard": {
      "command": "node",
      "args": ["/path/to/lizard-mcp/dist/stdio.js"],
      "env": { "LIZARD_TOKEN": "liz_your_key" }
    }
  }
}
```

A spawned process has no browser to run OAuth in, so the token comes from the
environment and binds the process to one user. Without it the server still
starts and lists its tools — calling one then returns a message asking for a
key.

## Configuration

| Variable | Default | What it does |
|---|---|---|
| `PORT` | `3000` | Port to listen on (HTTP only) |
| `PUBLIC_URL` | `http://localhost:$PORT` | The URL clients reach this server on. Sets the OAuth resource identifier, so it must match the real address in production. |
| `PLATFORM_URL` | `https://lizard.build` | The Lizard API this server talks to |
| `LIZARD_TOKEN` | — | API key for stdio mode, where there is no OAuth handshake. `LIZARD_API_KEY` works too. |

## Sandboxes profile

The standalone HTTP server also serves `/mcp/sandboxes`. This profile includes
sandbox creation, files, code execution, pause and resume, snapshots, forks and
port access, plus account, project, region, limits and billing reads. It excludes
CI, DNS, support, schedules and other platform tools. New tools stay out of this
profile until its allowlist includes them. Excluded tools cannot be called by name.

Use the same server origin with `/mcp/sandboxes` as the client URL. It has its own
OAuth resource metadata. `/mcp` and stdio still provide the full tool set. In-process
hosts can select the same profile with `getServer(token, { profile: "sandboxes" })`;
they must add the HTTP route and OAuth resource metadata themselves. Deploying this
package alone does not add a route to an in-process host.

This profile needs a Lizard workspace and project with permission to use Sandboxes.
It does not need CI access or an owned domain. Cloud usage still incurs charges.
It can attach an existing volume by ID, but cannot list or create volumes.

## Tools

| Area | Tools |
|---|---|
| Account | `whoami`, `workspace_list`, `workspace_create`, `workspace_delete`, `project_list`, `project_create`, `project_delete`, `project_pause`, `project_resume`, `workspace_pause`, `workspace_resume`, `region_list`, `billing_status`, `billing_summary` |
| Workspace limits | `workspace_limits_get`, `workspace_limits_set`, `workspace_resale_pricing_get`, `workspace_resale_pricing_set` |
| Services | `service_list`, `service_show`, `service_reveal`, `service_create`, `service_set`, `service_rename`, `service_delete`, `service_pause`, `service_resume`, `service_sleep_status`, `service_sleep_set`, `service_scale`, `service_get_port`, `service_set_port`, `addon_create` |
| Deploys | `deploy_redeploy`, `deploy_restart`, `deploy_events` |
| Functions | `functions_deploy`, `functions_invoke`, `functions_logs`, `functions_list` |
| Templates | `template_list`, `template_show`, `template_deploy` |
| Logs and metrics | `logs_tail`, `metrics_get` |
| Secrets | `secrets_list`, `secrets_reveal`, `secrets_set`, `secrets_delete`, `secrets_refs` |
| Domains | `domain_attach`, `domain_verify`, `domain_delete`, `domain_owned_list`, `domain_dns_list`, `domain_dns_update` |
| Volumes | `volume_list`, `volume_create`, `volume_resize`, `volume_delete` |
| Shared volumes | `shared_volume_list`, `shared_volume_create`, `shared_volume_attach`, `shared_volume_detach`, `shared_volume_delete` |
| GitHub connection | `git_connect`, `git_checkout`, `git_status` |
| Lizard Git | `repo_list`, `repo_create`, `repo_show`, `repo_delete`, `repo_files`, `repo_read_file`, `repo_commit`, `repo_commits`, `pr_list`, `pr_create`, `pr_show`, `pr_merge`, `ci_run_list`, `ci_run_show` |
| Sandboxes | `sandbox_list`, `sandbox_show`, `sandbox_reveal`, `sandbox_create`, `sandbox_exec`, `sandbox_read_file`, `sandbox_write_file`, `sandbox_list_files`, `sandbox_delete`, `sandbox_set_timeout`, `sandbox_set_idle_timeout`, `sandbox_pause`, `sandbox_resume`, `sandbox_snapshot`, `sandbox_snapshot_list`, `sandbox_snapshot_update`, `sandbox_snapshot_delete`, `sandbox_fork`, `sandbox_expose_port`, `sandbox_unexpose_port`, `sandbox_schedule`, `sandbox_schedule_list`, `sandbox_schedule_update`, `sandbox_schedule_run`, `sandbox_schedule_runs`, `sandbox_schedule_delete` |
| Config as code | `config_apply` |
| Support | `support`, `support_list`, `support_show`, `support_reply` |

Tool names use `snake_case` (not the MCP spec's permitted dots) to match OpenAI's function-name pattern `^[a-zA-Z0-9_-]{1,64}$`, which some ChatGPT/Codex surfaces enforce directly.

Every tool includes a title in both `title` and `annotations.title`. Read tools set `readOnlyHint: true`; all write tools set `destructiveHint: true` so clients can ask before changing resources. `service_reveal`, `secrets_reveal` and `sandbox_reveal`, the only tools that return plaintext credentials, change nothing but are not read-only (`readOnlyHint: false`, `destructiveHint: false`), so a client asks before running them, and they need `confirm: true`. Shell access to app services is unavailable, so the server exposes no service-shell tool. Use `sandbox_exec` to run commands in Lizard Sandboxes.

Destructive tools — `project_delete`, `workspace_delete`, `service_delete`, `secrets_delete`, `domain_delete`, `volume_delete`, `shared_volume_delete`, `sandbox_delete`, `sandbox_snapshot_delete`, `repo_delete`, and `domain_dns_update` with `remove` — require an explicit confirmation argument, so a client cannot delete anything or run arbitrary commands by accident. So do the tools that run or publish code or change a project in bulk: `functions_deploy`, `functions_invoke`, `repo_commit`, `pr_merge`, `config_apply`, `sandbox_schedule_run`, `sandbox_schedule_delete`, and `sandbox_schedule_update` when it changes `command`, `prompt` or `agent`. `support` and `support_reply`, which send text to the Lizard team, need it too.

`project_delete` puts the project's services and databases in trash for 3 days, but deletes its sandboxes, their volumes and snapshots at once.

`billing_status` is read-only: it shows the plan (one of the Pro tiers below, the trial, prepaid credits until November 1, 2026, or enterprise), the tier and the Billing link.

| Tier | `tier` | Price a month | Usage included | Trial | vCPU of Sandboxes at once | or Nano | or Small / Medium / Large / Big, one size only |
|---|---|---|---|---|---|---|---|
| Pro | `pro` | $19 | $19 | 7 days, $5 of usage | 60 | 100 | 30 / 15 / 7 / 3 |
| Pro 5x | `pro_99` | $99 | $99 | none | 330 | 500 | 165 / 82 / 41 / 20 |
| Pro 10x | `pro_199` | $199 | $199 | none | 660 | 1,000 | 330 / 165 / 82 / 41 |
| Pro 25x | `pro_499` | $499 | $499 | none | 1,800 | 2,500 | 900 / 450 / 225 / 112 |

Prices include taxes. Pro 5x, Pro 10x and Pro 25x have no sandbox start limits and 1 TB volumes. Pro 25x was called Pro 20x (with 2,000 Nano) before December 16, 2026; its `tier` is still `pro_499`. Starting, changing tier, paying for and cancelling Pro happen in the browser. When the account has to pay before it can create something, the tool error gives the platform's sentence with the page to open on its last line, and `structuredContent.error` carries the code (`PAYMENT_REQUIRED`), `paymentStatus` and the links.

### What the Lizard CLI has and this server does not

`test/parity/cli-coverage.json` maps every Lizard CLI command to the tools that cover it, or says why none does. The main gaps, on purpose:

- `lizard up` and other commands that read local files: a remote server never sees them. Deploy from a GitHub or Lizard Git repo instead, or commit files with `repo_commit`.
- API keys (`lizard keys`), payments (`lizard billing` changes), agent credentials (`lizard agents`): they handle secrets or money and belong in the browser or a terminal.
- Lizard Git admin (webhooks, branch rules, collaborators, CI secrets and environments, releases, labels, issues): the Lizard CLI and Lizard SDK cover them.
- Interactive tools: sandbox shell, VNC and desktop streams, live log streams.

Bought domains: an API key can read their DNS records but not change them. Changes (`domain_dns_update`, `domain_attach` on a bought domain) need a client connected with OAuth.

### Lizard Git

`repo_*`, `pr_*` and `ci_*` reach Lizard Git (lizard.build/git) with the caller's own token, as `Authorization: Bearer`. Lizard Git refuses API keys with scopes. Every commit is made on the server with `repo_commit`; there is no clone. To deploy a repository, call `service_create` with `repoUrl` set to `lizard:owner/name`. `LIZARD_GIT_URL` points the server at another Lizard Git (default `<PLATFORM_URL>/git`).

## Sandbox workflow

Lizard (lizard.build) provides Lizard Sandboxes for short-lived code execution. These resources are separate from app services. Start with `project_list`, then call `sandbox_create` with the chosen project and `confirm: true`. Keep the returned `sandboxId` for later calls.

```json
{"name":"sandbox_create","arguments":{"project":"YOUR_PROJECT_ID","lifetimeMs":300000,"confirm":true}}
```

Use `sandbox_write_file` to write a script, `sandbox_exec` to run it, and `sandbox_read_file` to read its results. Finish with `sandbox_delete`. Create, execute, write, and delete need the user's approval before the client sets `confirm: true`. The MCP server does not open a confirmation dialog.

Sandboxes use the `interpreter` template and size `small` unless `template` and `size` say otherwise, with `/workspace` as the default path. Sizes are `nano` (0.5 vCPU / 1 GB; only the `base`, `claude` and `codex` templates), `mini` (1 vCPU / 2 GB; only `base`, `claude`, `codex` and `interpreter`), `small` (2 vCPU / 4 GB), `medium` (4 vCPU / 8 GB), `large` (8 vCPU / 16 GB) and `big` (16 vCPU / 32 GB; paid plans only; `base`, `claude`, `codex`, `interpreter` and `desktop`). Nano, Mini and Big take no volume. The trial runs up to 4 vCPU of sandboxes at a time (1 Medium, 2 Small, 4 Mini or 8 Nano, or a mix), US regions only; Large and Big unlock after the first payment. Sandboxes expire after five minutes by default; `lifetimeMs` accepts 60,000–86,400,000 milliseconds (a day), and `sandbox_set_timeout` changes it later. On the trial a sandbox lives 1 hour at most, then it is deleted: a longer lifetime fails with `TRIAL_SANDBOX_LIFETIME`, and `sandbox_set_timeout` cannot extend it past 1 hour from its creation. Expiry or deletion loses all files except those on an attached volume, unless the sandbox was created with `onTimeout: "pause"` (or `sandbox_set_timeout` set it): then the end of its lifetime pauses it with its files, and a resume runs with no lifetime until `sandbox_set_timeout` sets one (not on the trial). `idleTimeoutMs` on `sandbox_create` (or `sandbox_set_idle_timeout` later; 60,000–604,800,000 ms, null = off) pauses the sandbox with its files once it has been idle that long: almost no CPU, almost nothing sent, no calls on it; running programs stop, and a resume restarts the clock (not every account has it yet: `IDLE_PAUSE_UNAVAILABLE`). Creation uses billed cloud resources. Host files, environment variables, and access tokens stay out of the sandbox.

`sandbox_pause` keeps files only and stops the sandbox (running processes end); `sandbox_resume` boots it fresh with its files. `sandbox_snapshot` saves a running sandbox to start new ones from in the same project (`sandbox_create` with `snapshotId`); with `accountWide: true` it restores in any project of any workspace with the same owner (same region), and `sandbox_snapshot_update` turns that on or off for an existing snapshot. An account that may not make account-wide snapshots gets `ACCOUNT_SNAPSHOTS_NOT_ALLOWED`; starting one in a workspace of another owner gets `SNAPSHOT_SCOPE`. `sandbox_fork` copies a running sandbox's files into new sandboxes; each copy boots fresh (no memory or running processes) and the source keeps running. `sandbox_expose_port` gives a port an HTTPS URL that carries its access token (other clients send it as `X-Lizard-Access-Token`). Pause, resume and snapshot wait up to two minutes for the platform to finish.

`sandbox_create` takes `environment`: the name of one of the project's sandbox environments, whose variables the sandbox starts with instead of the project's default ones (environments are set up in the dashboard under Sandboxes → Environment, or with the Lizard CLI). A schedule is set when a sandbox is created: `sandbox_schedule` works in the sandbox's first 15 minutes and an older sandbox answers `SCHEDULE_ONLY_AT_CREATE`, so create the sandbox and schedule it right after. A prompt schedule needs a sandbox from an agent template (`claude` or `codex`); otherwise it is refused with `AGENT_NOT_IN_SANDBOX`.

Commands run as root within the sandbox, default to a 60-second timeout, and accept up to 120 seconds. Cancellation, timeout, or an uncertain command request destroys the whole sandbox to stop remote work. The `confirm` field covers this loss of files. Use a sandbox created for the task; keep needed files elsewhere first. A normal nonzero exit code preserves the sandbox. Access or input rejection does not delete it. The server never retries commands automatically.

Text reads and writes accept up to 64 KiB of UTF-8. Each output stream is capped at 64 KiB and includes a truncation flag. All paths refer to the sandbox. `sandbox_show` and `sandbox_list` help check an uncertain result before retrying. `sandbox_delete` treats a sandbox that is already gone as a successful no-op.

Service and sandbox metadata responses mask connection credentials, environment values and build-log snippets, including create, update, pause and resume responses. Credential query parameters in URLs are masked too. Values inside environment and connection maps become strings (`***`), including numeric and boolean values; the reveal tools return the original values and types. For credentials, call `service_reveal` or `sandbox_reveal` (with `confirm: true`) only when the user asks for them; `secrets_list` always masks values and `secrets_reveal` shows them. The read tools refuse the old `reveal: true` argument with an error naming the reveal tool. Port tools return access credentials when the user asks to expose a sandbox port.

The HTTP server handles each call with its caller's Bearer token, including OAuth tokens and API keys. It keeps no shared sandbox handles or global SDK credentials. A disconnected client must reconnect to delete its sandbox; its finite lifetime remains the cleanup backstop.

## Support tickets

`support` sends the Lizard team a short report of a fault in Lizard, or a request for higher limits or a bigger plan. `support_reply` answers the team on a ticket. Both run only when you ask for them or agree to them: your assistant shows you the text first, and the call fails without `confirm: true`.

A ticket holds:

- the text you agreed to: a summary of the fault, what you expected, what happened, how to repeat it and the error;
- the name and version of your MCP client;
- your Lizard username, email, plan, payment status and total paid, and how many sandboxes you have running;
- the state of the sandbox or app the ticket names, if it names one.

Your conversation is not part of it, and the tools tell the assistant not to quote or sum it up. Lizard removes common kinds of keys and passwords from the text before it saves the ticket.

While a ticket has a reply you have not read, the server adds that reply to the end of other tool results, at most twice. `support_list` and `support_show` read your tickets and send nothing. The [privacy policy](https://lizard.build/privacy) covers how Lizard handles this data.

## Auth

The server speaks OAuth 2.1 as an MCP protected resource (RFC 9728). It holds no secrets of its own: every request carries a bearer token, and Lizard decides whether that token is valid. Both OAuth-issued tokens and `liz_` API keys work.

Each request builds a fresh server bound to the caller's token, so one process serves many users without sharing state.

Over stdio there is no OAuth and no per-request token — the key comes from the environment and the process serves one user, as described above.

## Tests

```bash
npm test        # unit and MCP transport tests, docs and CLI parity checks
npm run typecheck
npm run build
npm run audit:cli   # every Lizard CLI command mapped? (needs the CLI on PATH)
```

`npm run audit:live` calls every tool against the real platform: it creates a workspace named `mcp-audit-<time>`, works only inside it, deletes it at the end and writes a report to `audit-report.json`. It needs `LIZARD_TOKEN` (an API key with no scopes) and uses billed resources for about half an hour. Pass `--only sandbox,volume` to run some groups.

To test real sandbox resources, set `LIZARD_API_KEY`, `LIZARD_PROJECT_ID`, and `LIZARD_LIVE_TESTS=1`, then run `npm exec -- vitest run test/live/sandboxes.test.ts`. The test uses stdio MCP to create a sandbox, run shell and file tools, check timeout cleanup, and delete it. It uses billed resources; it does not deploy the MCP server.

`test/manual/mcp-inspector.md` covers end-to-end checks against a stub platform and a live one.

## Use it as a package

Every new `version` in `package.json` is released on `main` as
`@lizard-build/mcp` (a GitHub release with the `npm pack` file attached, see
`.github/workflows/release.yml`). The package exports `getServer(token)`, which
builds the MCP server for one caller, and `setPlatformUrl(url)` for a host that
runs it in-process. dragonlabs-platform installs it to serve the tools at
`https://lizard.build/mcp`: to ship a tool change there, bump the version
here, then point the platform's `server/package.json` at the new release.

## Deployed instance

Since 2026-11 the hosted server is part of the Lizard platform, at
`https://lizard.build/mcp`: dragonlabs-platform installs this package (see
above) and serves it from `server/src/routes/mcp.ts`. There is no separate
service to deploy.

The first address, `https://employ-woman-g1q2.us-east-1.onlizard.com/mcp`,
still works: the platform answers on it with that address as the resource, so
connectors added with it keep their sign-in.

## Publishing to Codex / ChatGPT

`.codex-plugin/plugin.json` is in place. This is a hosted remote MCP server (not
a bundled stdio one), so it's wired via `.app.json` + a registered connection,
not `.mcp.json`. That last step needs a human in a real ChatGPT session — it
isn't scriptable:

1. In ChatGPT: **Settings → Security and login → Developer mode** (turn it on).
2. Go to [ChatGPT Plugins](https://chatgpt.com/plugins) → **+** → enter the MCP
   server URL above → complete the connection.
3. Copy the resulting `plugin_asdk_app_...` ID from the browser URL.
4. Add `.app.json` at the repo root:
   ```json
   { "app": { "id": "plugin_asdk_app_..." } }
   ```
5. Add `"apps": "./.app.json"` to `.codex-plugin/plugin.json`.
6. Test locally via a marketplace entry (`@plugin-creator`, or hand-write
   `~/.agents/plugins/marketplace.json`), then submit through the
   [plugin submission portal](https://developers.openai.com/plugins/deploy/submission)
   for public review.

## License

MIT
