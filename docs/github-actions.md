# GitHub Actions setup

Start with the workflows in this repository:

- [PR review](https://github.com/dbpolito/opencode-ci/blob/main/.github/workflows/opencode-review-pr.yml): runs this checkout, attaches `review-pr`, and publishes findings.
- [Auth keepalive](https://github.com/dbpolito/opencode-ci/blob/main/.github/workflows/opencode-auth.yml): makes a small model request daily or on manual dispatch, saving rotated OAuth tokens.
- [Published package check](https://github.com/dbpolito/opencode-ci/blob/main/.github/workflows/opencode-smoke.yml): asks `opencode-ci@latest` to say hi daily or on manual dispatch, without building the checkout.
- [CI checks](https://github.com/dbpolito/opencode-ci/blob/main/.github/workflows/ci.yml): tests, typecheck, Node smoke test, and package validation.

For another repository, update the `github.repository` guard to name that repository, replace `node dist/cli.js` with `npx --yes opencode-ci@latest`, and remove the Bun install/build steps. Keep the step that installs both `review-pr` and `review`, the same-repository head check, and the member checks.

## OAuth

1. Set repository variable `OPENCODE_MODEL` to your model, for example `openai/gpt-6-luna`.
2. [Create an isolated CI login and upload it](../README.md#use-your-opencode-login-in-ci). The commands set `OPENCODE_CI_AUTH_JSON` without logging you out locally.
3. Choose a credential below to save rotated tokens. The built-in `GITHUB_TOKEN` can't update Actions secrets.
4. Commit the workflows and run **OpenCode auth keepalive** manually. A successful model request confirms the login. The save step runs only when credentials change, so check the next rotation to verify write access.

### GitHub App (recommended)

1. Create a private GitHub App with the repository permission **Secrets: Read and write**. Disable webhooks if you don't need them. Install it only on the target repository and approve the permission.
2. Generate a private key. In **Settings → Secrets and variables → Actions**, add the full PEM as the secret `OPENCODE_APP_PRIVATE_KEY`. Add the App's **Client ID** as the variable `OPENCODE_APP_CLIENT_ID`.
3. If migrating from a PAT, remove `PAT_TOKEN` after a successful write and check for other workflows using it before revoking the PAT.

The workflows mint a short-lived installation token for the current repository only when the auth file changes. The save step uses `gh secret set` to update `OPENCODE_CI_AUTH_JSON`. The token can overwrite any Actions secret in this repository. It runs on the same runner as the review, so keep the trust checks below.

Prefer a dedicated App. If you reuse an App, anyone holding its key can request its new permissions. Check every installation and explicitly limit tokens issued by other workflows before approving broader access.

### Fine-grained PAT (alternative)

Leave `OPENCODE_APP_CLIENT_ID` unset and store a fine-grained PAT in `PAT_TOKEN` with **Secrets: Read and write** for this repository only. Track its expiration. Once the client ID is set, an App authentication failure fails the job even if a PAT is still configured.

### Rotation and recovery

The workflows check for rotated credentials even after a failed session. GitHub-hosted runners are discarded after each job. If saving fails, fix the GitHub write permission first. If the provider then rejects the stored login, repeat the isolated login above and start a new run.

Repository secrets are loaded when a workflow is queued. Concurrent jobs can rotate the same OAuth credential and overwrite each other's saved tokens. Reviews use per-PR concurrency and cancel older reviews when a PR changes; keepalive has its own concurrency group. These groups do not serialize all users of the credential. A failed refresh or interrupted write-back may require a fresh login and reseed.

The keepalive request makes OpenCode check and refresh an expiring access token; copying the secret alone does not. Unchanged credentials are not rewritten. The daily schedule is a keepalive attempt, not a provider guarantee. Monitor failures.

The published package check uses a fresh `npx --yes opencode-ci@latest` install, like an npm consumer. It loads the same OAuth secret, asks the configured model to say hi, and saves rotated tokens. It shares the keepalive's concurrency group so these two jobs do not rotate tokens simultaneously. Ordinary PR CI still tests the checkout with the frozen lockfile.

## API key

Provider API keys are simpler for automation. Copy the review workflow, remove its auth load/save steps, and set the review step's environment:

```yaml
- name: Review
  env:
    OPENAI_API_KEY: ${{ secrets.OPENAI_API_KEY }}
  run: |
    npx --yes opencode-ci@latest run --auto --thinking \
      --agent "$REVIEW_AGENT" --model "$REVIEW_MODEL" --timeout 2700 \
      --title "review-pr $GITHUB_RUN_ID/$GITHUB_RUN_ATTEMPT" \
      --skill=review-pr \
      'Review and publish findings for the PR supplied in the environment.'
```

Set `OPENAI_API_KEY` as a repository secret and `OPENCODE_MODEL` as a repository variable, or use your provider's equivalents.

## Trust and artifacts

The review job only runs on `dbpolito/opencode-ci`. It accepts non-draft PRs from branches in that repository whose author association is `OWNER` or `MEMBER`. Fork copies and PRs from forks are excluded. Repository write access is required to manually dispatch auth refreshes or rerun workflows. Daily auth runs use trusted default-branch code; ordinary CI checks run for all PRs without auth secrets.

Only expose credentials to code and PR authors you trust. Never cache, log, or upload credential files. Sanitize captured logs before uploading them; console masking does not protect artifacts. See [credential safety and incident mitigation](security.md).

## Persistent self-hosted runner

On a trusted runner with a private home directory, seed `~/opencode-ci.auth.json` only if it is missing, with mode `0600`. Let later jobs reuse it rather than overwriting it from the original secret. Serialize jobs sharing the file, and back up or reseed it if refresh stops working. Ephemeral runners need the secret round-trip in the example workflows.
