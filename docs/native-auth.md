# OpenCode's native auth import/export

The CLI import/export behavior below was checked against OpenCode commit `4c33a253aa` (September 29, 2026, [PR #52139](https://github.com/anomalyco/opencode/pull/52139)). The runner uses `@opencode/sdk@2.5.1` and the SDK's `credential.create()` method to seed its temporary host.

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

Our current auth file is an object keyed by integration ID with one credential value per integration. Native exports are not accepted by `parseAuth` as-is. Do not substitute a native export in the current workflow.

Older key credentials may have setup-form answers in `configuration`. The runner accepts them and merges them into `metadata` for the SDK, with the legacy answers taking precedence on conflicts.

The runner still uses a read-only SQLite connection before every output write. This lets it mask newly committed tokens synchronously; the SDK's asynchronous `credential.list()` is not a drop-in replacement. The same reader handles shutdown, refreshed credential write-back, and local `auth export --db`, which never starts a service or applies migrations to the source database.
