# OpenCode CI

Use your OpenAI subscription to run OpenCode in CI. See what subagents are doing, run project commands, and load the skills your workflow needs.

![OpenCode CI terminal output showing two subagents replying, with their names colored](docs/subagent-output-terminal.png)

- [OpenAI subscription via OAuth](#use-your-opencode-login-in-ci): use your ChatGPT Plus/Pro login, with refreshed tokens saved for the next run.
- Subagent logs: see child agents' steps and replies.
- Project `/commands` and explicit `--skill` loading.
- Provider API keys work too.

Requires Node.js 24+. You don't need an installed OpenCode CLI to run it.

## Quick start

With a provider API key in your environment, or an exported login saved as described below:

```sh
npx opencode-ci run --model openai/gpt-6-luna 'Review this repository'
```

## Use your OpenCode login in CI

Give CI its own login so local and CI runs don't compete to rotate the same refresh token. You can keep your personal OpenCode session running.

For GitHub Actions, sign in to `gh`, replace `OWNER/REPO` below, and run the whole block in Bash. For ChatGPT Plus/Pro, choose OpenAI's ChatGPT OAuth method and finish the browser login.

```bash
(
  set -euo pipefail
  repo=OWNER/REPO
  dir=$(mktemp -d)
  trap 'rm -rf -- "$dir"' EXIT

  XDG_DATA_HOME="$dir" opencode auth login openai --standalone
  XDG_DATA_HOME="$dir" opencode auth export openai --standalone |
    npx --yes opencode-ci@latest auth import --integration openai --output "$dir/auth.json"
  gh secret set OPENCODE_CI_AUTH_JSON --repo "$repo" < "$dir/auth.json"
)
```

`--standalone` starts a private OpenCode server and `XDG_DATA_HOME` gives it a temporary database. Only the active OpenAI credential goes to GitHub. The subshell removes the temporary files on exit, including on failure. Never print or commit the export.

Next, [configure GitHub Actions to save refreshed tokens](docs/github-actions.md#oauth). Repeat the login only if CI needs a fresh credential. For other CI systems, replace `gh secret set` with your secret manager's upload command.

The runner reads `~/opencode-ci.auth.json` by default and saves rotated tokens there. For another path, use both `--auth-file PATH` and `--auth-output PATH`. Explicit auth inputs are not overwritten unless you supply an output path. Files are only rewritten when credentials change.

`run` and `models` also accept [native OpenCode auth exports](docs/native-auth.md). Refresh preserves the input format, including inactive accounts. `auth import` selects the active account for each requested integration and replaces the destination file. Include every integration you need.

If you already have a dedicated CI database, you can export directly to `~/opencode-ci.auth.json` (mode `0600`):

```sh
npx --yes opencode-ci@latest auth export --db /path/to/ci/opencode.db --integration openai
```

## Claude Agent

[Claude Agent](https://opencode.ai/docs/claude-agent) runs Claude Code on the CI host. Install Claude Code, give it a login, and connect the integration with an `external` credential. It holds no secret.

```sh
curl -fsSL https://claude.ai/install.sh | bash
export CLAUDE_CODE_OAUTH_TOKEN=...   # from `claude setup-token`, or use ANTHROPIC_API_KEY
export CLAUDE_AGENT_AUTH='{"claude-agent":{"type":"external","methodID":"claude-login"}}'
npx --yes -p opencode-ci -p @anthropic-ai/claude-agent-sdk@0.3.301 opencode-ci run \
  --auth-env CLAUDE_AGENT_AUTH --model 'claude-agent/opus#high' 'Review this repository'
```

`@anthropic-ai/claude-agent-sdk` is an optional peer of OpenCode, so install it next to the runner at the version OpenCode's `@opencode/core` declares. Claude Agent publishes its models after probing Claude Code, so `run` waits up to two minutes for the requested model before starting the session.

## Subagent output

```sh
npx opencode-ci run --skill=humanizer 'say hi to 2 subagents in parallel'
```

Child agents get their own labels in the log, so you can follow their steps and replies even when they overlap.

Output appears as text blocks complete. Missed events are recovered from saved messages before the child's completion line, including for reused sessions.

Tool/status output goes to stderr. Redirected assistant text and requested reasoning go to stdout. Capture both with:

```sh
npx opencode-ci run --thinking 'Review this repository' > review.log 2>&1
```

Tools use OpenCode's compact rendering as soon as they are called (`$` for shell, `→` for read, `✱` for search), with a running status. Completed tool blocks include elapsed time and available exit/timeout information alongside their results. Subagent sessions and execution outcomes are labelled too. Every 30 seconds, a progress update lists active work, time remaining, and the last session event. It reports activity, not proof that a command is making progress; tool output still appears on completion.

Use `--progress-interval 60` for fewer updates, or `--progress-interval 0` to disable them. Scheduled retries still show the attempt number and wait time. `--debug` includes call IDs, SDK process commands, arguments, working directories, internal event details, and session event types. Warnings retain diagnostic context and causes without debug mode. Cancellation reports outstanding tools and whether the session interruption request was acknowledged; acknowledgement does not confirm every external/container process exited.

The runner waits for background jobs and follow-up turns. A final `[usage]` line on stderr totals input, output, reasoning and cache tokens across the session tree, along with the SDK's estimated cost in USD. A zero cost can mean pricing is unavailable or the provider uses subscription billing.

### JSON output

```sh
npx opencode-ci run --format json 'Review this repository' > events.jsonl
jq -r 'select(.type == "text") | [.label, .part.text] | @tsv' events.jsonl
```

Each line is a JSON event. `sessionID`, `parentID` and `label` identify the speaker, including nested subagents. The main session has `parentID: null`. Events follow OpenCode's naming conventions: `step_start`, `text`, `reasoning` (with `--thinking`), `tool_use`, `step_finish`, `retry`, `background_wait`, and `error`. The runner adds a `usage` summary. Diagnostics stay on stderr. Treat JSON logs as sensitive: they include tool inputs and results.

### Secret masking

Known environment and auth secrets, including refreshed tokens, are replaced with `[REDACTED]` on both streams. Raw, JSON-escaped, and URL-encoded forms are covered. The CLI emits no secret-bearing `::add-mask::` commands.

GitHub console masking does not sanitize uploaded files. Earlier versions could leak credentials through captured masking commands: **remove affected artifacts, revoke/rotate exposed credentials, and sanitize logs before upload**. Read the [limits and cleanup guidance](docs/security.md).

## `/commands` and skills

Run a command defined in your OpenCode project:

```sh
npx opencode-ci run '/review the changed tests'
```

Require installed skills with repeatable `--skill` flags:

```sh
npx skills add dbpolito/skills --skill review-pr review -g -a opencode -y
npx opencode-ci run --auto --skill=review-pr 'Review and publish findings for PR #123 in owner/repo'
npx opencode-ci run --skill=review-pr --skill=security 'Review this PR'
```

Missing required skills fail the run. `--skill` cannot be combined with a `/command` prompt.

Use `--skill` in CI: `@review-pr` and `@skill:review-pr` mentions can be left as plain text when the skill catalog isn't ready. See [issue #51680](https://github.com/anomalyco/opencode/issues/51680) and [PR #50430](https://github.com/anomalyco/opencode/pull/50430).

The [review-pr skill](https://github.com/dbpolito/skills/tree/main/skills/review-pr) loads [review](https://github.com/dbpolito/skills/tree/main/skills/review) to investigate changes. Install both and pass `--skill=review-pr` to start the review.

PR reviews require `git`, authenticated `gh`, `jq`, the PR head checked out, and enough history to compare the PR's base and head commits. Publishing requires PR review permissions. To let the bot approve PRs, enable that option in the repository's Actions settings.

## GitHub Actions

Copy a workflow to get started:

- [PR review](https://github.com/dbpolito/opencode-ci/blob/main/.github/workflows/opencode-review-pr.yml): builds and runs this checkout, attaches `review-pr`, and publishes findings.
- [Auth keepalive](https://github.com/dbpolito/opencode-ci/blob/main/.github/workflows/opencode-auth.yml): makes a small model request daily or on manual dispatch, saving rotated OAuth tokens.
- [Published package check](https://github.com/dbpolito/opencode-ci/blob/main/.github/workflows/opencode-smoke.yml): asks `opencode-ci@latest` to say hi daily or on manual dispatch.
- [CI checks](https://github.com/dbpolito/opencode-ci/blob/main/.github/workflows/ci.yml): tests, typecheck, Node smoke test, and package validation.

For another repository, replace `node dist/cli.js` with `npx --yes opencode-ci@latest` and update the review workflow's repository guard. The [setup guide](docs/github-actions.md) covers OAuth secrets, API keys, token rotation, and self-hosted runners.

Only expose credentials to trusted code and PR authors. The review job runs only on this repository and excludes PRs from forks and outside collaborators.

## Running unattended

- No interactive questions. Requests for other interactive input fail the run.
- Web search defaults to `random` to avoid interactive provider selection. Explicit provider settings and disabled web search are preserved.
- Use `--auto` to approve permission requests once; configured denials still apply.
- Failed sessions fail the job. The default timeout is 45 minutes; SIGINT and SIGTERM interrupt active work.
- Each run starts a fresh session and database.
- With a prompt argument, the runner waits up to one second for stdin to start, then reads it through EOF. For slow pipelines, send the entire prompt on stdin without a prompt argument.

Project config and plugins load by default. Use `--skip-project-config` to skip checkout-provided configuration; it is not a sandbox. See [runtime behavior and configuration](docs/behavior.md) for details.

## Command options

The CLI has `run`, `models`, `auth export`, `auth import`, and `--version`:

```sh
npx opencode-ci run --model openai/gpt-6-luna --agent build 'Review the changed files'
```

List the models available to your CI credentials without sending a model request:

```sh
npx opencode-ci models
npx opencode-ci models openai
npx opencode-ci models --json
```

`models` uses the same default auth file and supports `--auth-file`, `--auth-env`, `--auth-output`, `--directory`, and `--skip-project-config`. Its default timeout is 120 seconds. JSON output contains only model IDs and names, not provider settings or credentials. This is the current catalog snapshot; it does not prove a live request will succeed.

| `run` flag | What it does |
| --- | --- |
| `--directory PATH` | Work in a project directory (default: current directory) |
| `--model provider/model#variant`, `-m` | Choose a model and optional variant |
| `--variant NAME` | Use a variant of the chosen or default model |
| `--agent NAME` | Choose an agent |
| `--format default\|json` | Human-readable logs (default) or newline-delimited JSON events |
| `--skill ID` | Require a skill by ID; repeat for multiple skills |
| `--file PATH`, `-f` | Include a file, up to 10 MiB; repeat for multiple files |
| `--thinking` | Print reasoning blocks when available |
| `--auto` | Approve each permission request once |
| `--skip-project-config` | Skip project/ancestor configuration and plugin discovery; keep global configuration |
| `--title TITLE` | Set the session title |
| `--timeout SECONDS` | Stop after this many seconds (default: 2700) |
| `--progress-interval SECONDS` | Progress update interval (default: 30; 0 disables) |
| `--debug` | Include detailed SDK diagnostics and session event types |
| `--auth-env NAME` | Read auth JSON from an environment variable |
| `--auth-file PATH` | Read auth JSON from a specific file instead of `~/opencode-ci.auth.json` |
| `--auth-output PATH` | Save refreshed auth JSON to a specific file (the default file is updated automatically) |

`auth export` reads a local database via `--db PATH`. `auth import` reads a native OpenCode export from stdin. Both require one or more `--integration ID` flags and write to `~/opencode-ci.auth.json` unless you set `--output PATH`.

## Working on this project

You need Bun to build and test:

```sh
bun install --frozen-lockfile
bun test
bun run typecheck
bun run smoke:node
npm pack --dry-run
```

The Node smoke test also checks timeout handling, inherited CI variables, and child-session question restrictions without a model request. `npm publish` builds the package automatically through `prepack`.

### Releasing

The [publish workflow](.github/workflows/publish.yml) publishes to npm when a GitHub release is published. It runs tests, typecheck, and the Node smoke test before publishing with provenance. Stable releases use the `latest` npm tag; GitHub prereleases use `next`.

One-time setup: in the npm package's settings, add a **trusted publisher** for GitHub Actions with owner `dbpolito`, repository `opencode-ci`, and workflow filename `publish.yml`. No npm token secret is required.

To release, update `version` in `package.json`, commit it, and publish a GitHub release with a matching tag (for example, `v0.1.22` for version `0.1.22`). The workflow checks out that tag and rejects version mismatches. Each release must use a version that has not already been published to npm.

## License

[MIT](LICENSE)
