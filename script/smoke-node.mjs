import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { OpenCode } from "@opencode/sdk"
import packageJSON from "../package.json" with { type: "json" }
import { noninteractive } from "../src/noninteractive.ts"
import { waitForPlugins } from "../src/startup.ts"
import { seedAuth } from "../src/auth.ts"

// Keep stdin open: the CLI's own timeout must cancel the read before SDK startup.
const stdinTimeout = await new Promise((resolve, reject) => {
  const child = spawn(process.execPath, ["dist/cli.js", "run", "--timeout", "0.05", "Hello"], {
    stdio: ["pipe", "pipe", "pipe"],
  })
  let stderr = ""
  child.stderr.setEncoding("utf8").on("data", (text) => { stderr += text })
  child.on("error", reject)
  const deadline = setTimeout(() => { child.kill("SIGKILL"); reject(new Error("CLI did not time out while reading stdin")) }, 15_000)
  child.on("close", (code) => { clearTimeout(deadline); resolve({ code, stderr }) })
})
assert.equal(stdinTimeout.code, 124, stdinTimeout.stderr)
assert.match(stdinTimeout.stderr, /Timed out after 0.05s/)

const help = spawnSync(process.execPath, ["dist/cli.js", "--help"], { encoding: "utf8" })
assert.equal(help.status, 0, help.stderr)
assert.match(help.stdout, /Usage: opencode-ci/)
const runHelp = spawnSync(process.execPath, ["dist/cli.js", "run", "--help"], { encoding: "utf8" })
assert.equal(runHelp.status, 0, runHelp.stderr)
assert.match(runHelp.stdout, /--auth-output/)
assert.match(runHelp.stdout, /--skip-project-config/)
assert.match(runHelp.stdout, /--progress-interval/)
assert.match(runHelp.stdout, /--debug/)
assert.match(runHelp.stdout, /--format/)
const modelsHelp = spawnSync(process.execPath, ["dist/cli.js", "models", "--help"], { encoding: "utf8" })
assert.equal(modelsHelp.status, 0, modelsHelp.stderr)
assert.match(modelsHelp.stdout, /--json/)
assert.match(modelsHelp.stdout, /--auth-env/)
assert.match(modelsHelp.stdout, /--debug/)
const invalidProgress = spawnSync(process.execPath, ["dist/cli.js", "run", "--progress-interval", "-1", "Hello"], { encoding: "utf8" })
assert.equal(invalidProgress.status, 1, invalidProgress.stderr)
assert.match(invalidProgress.stderr, /--progress-interval must be nonnegative/)
const version = spawnSync(process.execPath, ["dist/cli.js", "--version"], { encoding: "utf8" })
assert.equal(version.status, 0, version.stderr)
assert.equal(version.stdout.trim(), packageJSON.version)
const missingCommand = spawnSync(process.execPath, ["dist/cli.js", "Hello"], { encoding: "utf8" })
assert.equal(missingCommand.status, 1, missingCommand.stderr)
assert.match(missingCommand.stderr, /unknown command 'Hello'/)
const conflict = spawnSync(process.execPath, ["dist/cli.js", "run", "--auth-file", "unused.json", "--auth-env", "TEST_AUTH", "Hello"], { encoding: "utf8" })
assert.equal(conflict.status, 1, conflict.stderr)
assert.match(conflict.stderr, /cannot be used with option/)

const maskedArgument = spawnSync(process.execPath, ["dist/cli.js", "test-api-key-value"], {
  encoding: "utf8", env: { ...process.env, OPENAI_API_KEY: "test-api-key-value", GITHUB_ACTIONS: "false" },
})
assert.equal(maskedArgument.status, 1, maskedArgument.stderr)
assert.match(maskedArgument.stderr, /unknown command '\[REDACTED\]'/)
assert.ok(!maskedArgument.stderr.includes("test-api-key-value"))

const invalid = spawnSync(process.execPath, ["dist/cli.js", "run", "--model", "invalid", "Hello"], {
  encoding: "utf8", timeout: 60_000,
})
assert.equal(invalid.status, 1, invalid.error?.message ?? invalid.stderr)
assert.match(invalid.stderr, /Invalid model reference/)

const unavailable = spawnSync(process.execPath, ["dist/cli.js", "run", "--skip-project-config", "--model", "missing/test", "--timeout", "3", "Hello"], {
  encoding: "utf8", timeout: 20_000,
})
assert.equal(unavailable.status, 124, unavailable.error?.message ?? unavailable.stderr)
assert.match(unavailable.stderr, /Waiting for model missing\/test/)
assert.match(unavailable.stderr, /Timed out after 3s/)

const catalog = spawnSync(process.execPath, ["--input-type=module", "-e", `
  import assert from 'node:assert/strict';
  import { OpenCode } from '@opencode/sdk';
  import { waitForPlugins } from ${JSON.stringify(new URL("../src/startup.ts", import.meta.url).href)};
  const host = await OpenCode.create({ database: { path: ':memory:' }, config: { project: false } });
  try {
    await waitForPlugins(host, process.cwd());
    const models = await host.model.list();
    assert.ok(models.data.some(model => model.providerID === 'openai' && model.id === 'gpt-6.1-sol'), 'SDK catalog must support the configured review model');
  } finally { await host.close(); }
`], { encoding: "utf8", timeout: 30_000, env: { ...process.env, OPENAI_API_KEY: "smoke-test-key" } })
assert.equal(catalog.status, 0, catalog.error?.message ?? catalog.stderr)

const temp = mkdtempSync(join(tmpdir(), "opencode-ci-smoke-"))
try {
  const oauthCatalog = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import assert from 'node:assert/strict';
    import { OpenCode } from '@opencode/sdk';
    import { seedAuth } from ${JSON.stringify(new URL("../src/auth.ts", import.meta.url).href)};
    import { waitForPlugins } from ${JSON.stringify(new URL("../src/startup.ts", import.meta.url).href)};
    const path = ${JSON.stringify(join(temp, "oauth-catalog.db"))};
    const host = await OpenCode.create({ database: { path }, config: { project: false } });
    try {
      // No model cache or metadata: a fresh CI database must use the OAuth
      // fallback catalog. Fake unexpired tokens avoid any refresh request.
      await seedAuth(host.credential, { openai: {
        type: 'oauth', methodID: 'chatgpt-token-sharing', access: 'smoke-test-token',
        refresh: '', expires: Date.now() + 3600000,
      } });
      await waitForPlugins(host, process.cwd());
      const models = await host.model.list();
      assert.ok(models.data.some(model => model.providerID === 'openai' && model.id === 'gpt-6.1-sol'), 'ChatGPT token-sharing fallback must support the review model without a cached inventory');
    } finally { await host.close(); }
  `], { encoding: "utf8", timeout: 30_000 })
  assert.equal(oauthCatalog.status, 0, oauthCatalog.error?.message ?? oauthCatalog.stderr)

  const modelsAuth = { openai: {
    type: "oauth", methodID: "chatgpt-token-sharing", access: "smoke-cli-token",
    refresh: "", expires: Date.now() + 3600000,
  } }
  const modelsOutput = join(temp, "models-auth.json")
  const imported = join(temp, "imported.json")
  const native = spawnSync(process.execPath, ["dist/cli.js", "auth", "import", "--integration", "openai", "--output", imported], {
    encoding: "utf8", input: JSON.stringify([
      { id: "old", integrationID: "openai", label: "old", active: false, value: { type: "key", key: "inactive-secret" } },
      { id: "current", integrationID: "openai", label: "current", active: true, value: modelsAuth.openai },
      { id: "other", integrationID: "anthropic", label: "other", active: true, value: { type: "key", key: "other-secret" } },
    ]),
  })
  assert.equal(native.status, 0, native.stderr)
  assert.doesNotMatch(native.stdout + native.stderr, /inactive-secret|other-secret|smoke-cli-token/)
  assert.deepEqual(JSON.parse(readFileSync(imported, "utf8")), modelsAuth)
  assert.equal(statSync(imported).mode & 0o777, 0o600)
  const models = spawnSync(process.execPath, ["dist/cli.js", "models", "openai", "--json", "--directory", temp,
    "--skip-project-config", "--auth-env", "TEST_MODELS_AUTH", "--auth-output", modelsOutput], {
    encoding: "utf8", timeout: 30_000, env: { ...process.env, TEST_MODELS_AUTH: JSON.stringify(modelsAuth) },
  })
  assert.equal(models.status, 0, models.error?.message ?? models.stderr)
  const available = JSON.parse(models.stdout)
  assert.ok(available.some(model => model.id === "openai/gpt-6.1-sol"))
  assert.ok(available.every(model => Object.keys(model).sort().join(",") === "id,name" && model.id.startsWith("openai/")))
  assert.ok(!(models.stdout + models.stderr).includes(modelsAuth.openai.access))
  assert.deepEqual(JSON.parse(readFileSync(modelsOutput, "utf8")), modelsAuth)
  assert.equal(statSync(modelsOutput).mode & 0o777, 0o600)

  // Unlike run, models must not wait for stdin to close.
  const modelsWithoutInput = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["dist/cli.js", "models", "missing", "--json", "--timeout", "15"], {
      stdio: ["pipe", "pipe", "pipe"],
    })
    let stdout = ""
    let stderr = ""
    child.stdout.setEncoding("utf8").on("data", (text) => { stdout += text })
    child.stderr.setEncoding("utf8").on("data", (text) => { stderr += text })
    child.on("error", reject)
    const deadline = setTimeout(() => { child.kill("SIGKILL"); reject(new Error("models waited for stdin")) }, 30_000)
    child.on("close", (code) => { clearTimeout(deadline); resolve({ code, stdout, stderr }) })
  })
  assert.equal(modelsWithoutInput.code, 0, modelsWithoutInput.stderr)
  assert.deepEqual(JSON.parse(modelsWithoutInput.stdout), [])

  const auth = {
    openai: { type: "oauth", methodID: "chatgpt-browser", access: "test-access", refresh: "test-refresh", expires: 123456, metadata: { accountID: "test-account" } },
    anthropic: { type: "key", key: "test-key" },
  }
  const output = join(temp, "refreshed.json")
  const failed = spawnSync(process.execPath, ["dist/cli.js", "run", "--format", "json", "--auth-env", "TEST_AUTH", "--auth-output", output, "--model", "test-access:test-refresh:test-key:test-account", "Hello"], {
    encoding: "utf8", timeout: 60_000, env: { ...process.env, TEST_AUTH: JSON.stringify(auth), GITHUB_ACTIONS: "false" },
  })
  assert.equal(failed.status, 1, failed.error?.message ?? failed.stderr)
  assert.match(failed.stderr, /Invalid model reference/)
  assert.equal(JSON.parse(failed.stdout).type, "error")
  assert.match(failed.stderr, /\[REDACTED\]:\[REDACTED\]:\[REDACTED\]:\[REDACTED\]/)
  for (const value of [auth.openai.access, auth.openai.refresh, auth.anthropic.key, auth.openai.metadata.accountID]) {
    assert.ok(!(failed.stdout + failed.stderr).includes(value))
  }
  assert.deepEqual(JSON.parse(readFileSync(output, "utf8")), auth)
  assert.equal(statSync(output).mode & 0o777, 0o600)

  const dbPath = join(temp, "opencode.db")
  let tools = []
  const host = await OpenCode.create({ database: { path: dbPath }, plugins: [noninteractive, {
    id: "opencode-ci.smoke",
    async setup(ctx) { tools = (await ctx.tool.list()).map((tool) => tool.id) },
  }] })
  try {
    const session = await host.session.create({ location: { directory: temp } })
    const child = await host.session.create({ parentID: session.id })
    await waitForPlugins(host, child.location.directory)
    assert.ok(tools.includes("shell"), "SDK tools were not activated")
    assert.ok(!tools.includes("question"), "question must not be registered, including for child sessions")

    const variables = { CI: "true", GITHUB_ACTIONS: "true", PR_NUMBER: "123", OPENCODE_CI_TEST: "inherited" }
    const previous = Object.fromEntries(Object.keys(variables).map((key) => [key, process.env[key]]))
    try {
      Object.assign(process.env, variables)
      const script = `require('node:fs').writeFileSync('environment.json', JSON.stringify(Object.fromEntries(${JSON.stringify(Object.keys(variables))}.map(key => [key, process.env[key]]))))`
      await host.session.shell({ sessionID: session.id, command: `${JSON.stringify(process.execPath)} -e ${JSON.stringify(script)}` })
      await host.experimental.session.wait({ sessionID: session.id }, { signal: AbortSignal.timeout(15_000) })
      assert.deepEqual(JSON.parse(readFileSync(join(temp, "environment.json"), "utf8")), variables)
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    }
    await seedAuth(host.credential, auth)
  } finally { await host.close() }
  for (const provider of [undefined, "exa", false]) {
    const directory = join(temp, `websearch-${String(provider)}`)
    mkdirSync(directory)
    const configuration = provider === undefined ? {} : { websearch: provider === false ? false : { provider } }
    const script = `
      import assert from 'node:assert/strict';
      import { OpenCode } from ${JSON.stringify(import.meta.resolve("@opencode/sdk"))};
      import { noninteractive } from ${JSON.stringify(new URL("../src/noninteractive.ts", import.meta.url).href)};
      import { waitForPlugins } from ${JSON.stringify(new URL("../src/startup.ts", import.meta.url).href)};
      const host = await OpenCode.create({
        config: { project: false, content: ${JSON.stringify(JSON.stringify(configuration))} },
        database: { path: ${JSON.stringify(join(directory, "opencode.db"))} },
        plugins: [noninteractive, {
          id: 'opencode-ci.smoke.websearch',
          async setup(ctx) {
            await ctx.websearch.transform(editor => {
              for (const id of ['exa', 'firecrawl', 'parallel', 'tavily', 'tinyfish'])
                editor.add({ id, name: id, execute: async () => [] });
            });
          },
        }],
      });
      try {
        await waitForPlugins(host, process.cwd());
        ${provider === false ? `await assert.rejects(host.websearch.query({ query: 'smoke' }), /disabled/i);` : `const result = await host.websearch.query({ query: 'smoke' });
        ${provider === undefined ? `assert.ok(['exa', 'firecrawl', 'parallel', 'tavily', 'tinyfish'].includes(result.data.providerID));` : `assert.equal(result.data.providerID, ${JSON.stringify(provider)});`}`}
      } finally { await host.close(); }
    `
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], { cwd: directory, encoding: "utf8", timeout: 60_000 })
    assert.equal(result.status, 0, result.error?.message ?? result.stderr)
  }
  const exported = join(temp, "export.json")
  const result = spawnSync(process.execPath, ["dist/cli.js", "auth", "export", "--db", dbPath, "--integration", "openai", "--integration", "anthropic", "--output", exported], { encoding: "utf8" })
  assert.equal(result.status, 0, result.error?.message ?? result.stderr)
  assert.deepEqual(JSON.parse(readFileSync(exported, "utf8")), auth)
  assert.equal(statSync(exported).mode & 0o777, 0o600)

  const project = join(temp, "project")
  mkdirSync(project)
  const plugin = join(temp, ".opencode", "plugins", "smoke")
  mkdirSync(plugin, { recursive: true })
  const marker = join(temp, "plugin-loaded")
  writeFileSync(join(plugin, "index.js"), `import { writeFileSync } from "node:fs";
    export default { id: "smoke.project", async setup(ctx) {
      writeFileSync(${JSON.stringify(marker)}, "loaded");
      await ctx.command.transform(editor => editor.add({ name: "noop", execute: async () => {} }));
    } }`)
  const nativeInput = [
    { id: "inactive", integrationID: "openai", label: "other", active: false, value: { type: "key", key: "inactive-secret" } },
    { id: "selected", integrationID: "openai", label: "CI", active: true, value: modelsAuth.openai },
  ]
  const nativeOutput = join(temp, "native-output.json")
  // Keep stdin open and silent: an explicit prompt should proceed after one second.
  const noop = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["dist/cli.js", "run", "--directory", project, "--timeout", "15",
      "--format", "json", "--auth-env", "NATIVE_INPUT", "--auth-output", nativeOutput, "/noop"], {
      env: { ...process.env, NATIVE_INPUT: JSON.stringify(nativeInput) }, timeout: 30_000,
    })
    let stdout = "", stderr = ""
    child.stdout.setEncoding("utf8").on("data", text => { stdout += text })
    child.stderr.setEncoding("utf8").on("data", text => { stderr += text })
    child.on("error", reject)
    child.on("close", status => resolve({ status, stdout, stderr }))
  })
  assert.equal(noop.status, 0, noop.error?.message ?? noop.stderr)
  assert.equal(JSON.parse(noop.stdout).type, "usage")
  assert.doesNotMatch(noop.stdout + noop.stderr, /inactive-secret|smoke-cli-token/)
  assert.deepEqual(JSON.parse(readFileSync(nativeOutput, "utf8")), nativeInput)
  // With no argument, delayed stdin is the prompt, even beyond the one-second grace.
  const piped = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["dist/cli.js", "run", "--directory", project, "--timeout", "15",
      "--auth-file", nativeOutput], { timeout: 30_000 })
    let stderr = ""
    child.stderr.setEncoding("utf8").on("data", text => { stderr += text })
    const send = setTimeout(() => child.stdin.end("/noop\n"), 1500)
    child.on("error", reject)
    child.on("close", status => { clearTimeout(send); resolve({ status, stderr }) })
  })
  assert.equal(piped.status, 0, piped.stderr)
  for (const skip of [false, true]) {
    rmSync(marker, { force: true })
    const host = await OpenCode.create({
      database: { path: join(temp, `config-${skip}.db`) },
      ...(skip ? { config: { project: false } } : {}),
    })
    try {
      await waitForPlugins(host, project, AbortSignal.timeout(15_000))
      assert.equal(existsSync(marker), !skip, "project plugin discovery must follow config.project")
    } finally { await host.close() }
  }
} finally { rmSync(temp, { recursive: true, force: true }) }
console.log("Node CLI and embedded OpenCode SDK smoke test passed")
