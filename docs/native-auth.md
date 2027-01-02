# OpenCode's native auth import/export

The native credential format was verified with OpenCode CLI 2.6.7. The runner uses `@opencode/sdk` 2.6.7 and `credential.create()` to seed its temporary host.

For a new CI setup, [create an isolated login](../README.md#use-your-opencode-login-in-ci). The examples below use the current OpenCode account. Use them with a dedicated CI session to avoid sharing a rotating refresh token with your personal session.

## Use a native export directly

`run` and `models` recognize native arrays and the original CI object in `~/opencode-ci.auth.json`, `--auth-file`, and `--auth-env`. Each integration in a native array needs exactly one active credential. Only active credentials are loaded into the SDK. Refresh updates their values and retains inactive accounts, IDs, labels, ordering, and other entry fields. Explicit inputs need `--auth-output` to save changes.

```sh
(umask 077; opencode auth export openai > ci-native.json)
npx opencode-ci models openai --auth-file ci-native.json --auth-output ci-native.json
```

Native exports include all saved accounts for the selected integration. Prefer a dedicated CI credential. Existing CI files need no migration.

For in-place refresh, the runner merges rotated values into the current file and refuses to overwrite a conflicting token or account selection. Serialize jobs sharing a file: the final check and atomic rename are separate operations.

## Convert a native export for older runners or to limit access

```sh
opencode auth export openai | npx --yes opencode-ci auth import --integration openai
```

This writes `~/opencode-ci.auth.json` with mode `0600`. Use `--output PATH` for a different destination. The command replaces a CI file with the requested integrations and refuses to overwrite a native array. Repeat `--integration ID` to select more than one from a single export. Each requested integration must have exactly one active account. Missing, ambiguous, or invalid selections fail before the file is written.

## Commands

Export one integration to a private file:

```sh
(umask 077; opencode auth export openai > openai-credentials.json)
```

Import that file, or read it from stdin:

```sh
opencode auth import openai-credentials.json
opencode auth import < openai-credentials.json
```

These commands use the OpenCode service/client, not direct SQLite access. They also accept the shared server options. Export without a target includes every integration; targeting `openai` includes all its saved accounts, not just the selected one. Environment-only connections are not exported.

Export writes real secrets to stdout. Its warning appears only when stdout is a TTY, and the CLI does not set file permissions on shell redirection. Use `umask 077`, never `tee`, and never include the result in logs or artifacts.

## Format and import behavior

The export is an array of entries with `id`, `integrationID`, `label`, `active`, and `value`. The value contains the API key or OAuth access/refresh tokens, expiry, method ID, and optional metadata/configuration.

Import validates the array and creates missing entries. Existing IDs are skipped, not overwritten. Existing destination account selections are preserved; integrations new to the destination adopt the exported selection. Import reports counts on stderr.

Repeated import does **not** update rotated tokens. It is a transfer tool, not credential synchronization.

## Fit for opencode-ci

The original CI format is an object keyed by integration ID with one credential value per integration. `opencode-ci auth export` and `opencode-ci auth import` both produce this format.

Older key credentials may have setup-form answers in `configuration`. The runner accepts them and merges them into `metadata` for the SDK, with the legacy answers taking precedence on conflicts.

The runner still uses a read-only SQLite connection before every output write. This lets it mask newly committed tokens synchronously; the SDK's asynchronous `credential.list()` is not a drop-in replacement. The same reader handles shutdown, refreshed credential write-back, and local `auth export --db`, which never starts a service or applies migrations to the source database.
