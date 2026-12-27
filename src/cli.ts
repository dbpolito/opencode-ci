#!/usr/bin/env node
import { OpenCode } from "@opencode/sdk"
import { Command, Option } from "commander"
import { mkdtemp, rm, stat } from "node:fs/promises"
import { homedir, tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { text } from "node:stream/consumers"
import { addAbortSignal } from "node:stream"
import { once } from "node:events"
import { format } from "node:util"
import packageJSON from "../package.json" with { type: "json" }
import { getAuth, importAuth, loadDocument, openAuthReader, parseDocument, saveAuth, seedAuth, type Auth } from "./auth"
import { run } from "./run"
import { noninteractive } from "./noninteractive"
import { createOutput } from "./mask"
import { listModels } from "./models"
import { renderLog } from "./log"
import { waitForPlugins } from "./startup"

let currentAuth: (() => Auth) | undefined
const mask = createOutput(process.env, process.stdout, process.stderr, () => currentAuth?.())
const { write, writeStatus } = mask

// Some SDK/plugin diagnostics use console directly rather than the host logger.
// Keep stdout machine-readable and apply the same secret masking to those logs.
for (const method of ["log", "info", "debug", "warn", "error"] as const)
  console[method] = (...args: unknown[]) => writeStatus(`${format(...args)}\n`)

const collect = (value: string, previous: string[]) => [...previous, value]

type HostFlags = {
  directory?: string
  skipProjectConfig?: boolean
  timeout: string
  authFile?: string
  authEnv?: string
  authOutput?: string
  debug?: boolean
}

type RunFlags = HostFlags & {
  format: "default" | "json"
  model?: string
  variant?: string
  agent?: string
  skill: string[]
  file: string[]
  title?: string
  thinking?: boolean
  auto?: boolean
  progressInterval: string
}

let cancellation: "SIGINT" | "SIGTERM" | "timeout" | undefined
let timeoutSeconds = 2700

async function executeWithHost(
  options: HostFlags,
  task: (client: OpenCode.Interface, directory: string, signal: AbortSignal, deadline: number) => Promise<void>,
  prepare?: (signal: AbortSignal) => Promise<void>,
) {
  const defaultAuthFile = join(homedir(), "opencode-ci.auth.json")
  const directory = resolve(options.directory ?? process.cwd())
  timeoutSeconds = Number(options.timeout)
  if (!Number.isFinite(timeoutSeconds) || timeoutSeconds <= 0 || timeoutSeconds * 1000 > 2_147_483_647)
    throw new Error("--timeout must be positive seconds, at most 2147483.647")

  const controller = new AbortController()
  const deadline = Date.now() + timeoutSeconds * 1000
  const cancel = (reason: "SIGINT" | "SIGTERM" | "timeout") => {
    // A second cancellation is a hard stop if a provider or cleanup is stuck.
    if (cancellation) process.exit(cancellation === "SIGTERM" ? 143 : cancellation === "SIGINT" ? 130 : 124)
    cancellation = reason
    writeStatus(`[run] Cancelling: ${reason}; interrupting active work\n`)
    process.exitCode = reason === "SIGINT" ? 130 : reason === "SIGTERM" ? 143 : 124
    controller.abort(new Error(reason))
    // CI may send only one signal; do not leave a stuck provider or request running forever.
    setTimeout(() => process.exit(process.exitCode ?? 1), 10_000).unref()
  }
  const interrupt = () => cancel("SIGINT")
  const terminate = () => cancel("SIGTERM")
  process.on("SIGINT", interrupt)
  process.on("SIGTERM", terminate)
  const timer = setTimeout(() => cancel("timeout"), timeoutSeconds * 1000)
  try {
    await prepare?.(controller.signal)
    controller.signal.throwIfAborted()
    const implicitAuth = !options.authFile && !options.authEnv
    const document = options.authEnv ? parseDocument(process.env[options.authEnv] ?? "") : await loadDocument(options.authFile ?? defaultAuthFile, implicitAuth)
    const auth = document?.auth
    for (const entry of document?.entries ?? []) mask.auth({ credential: entry.value })
    if (auth) mask.auth(auth)
    if (options.authOutput && !auth) throw new Error("--auth-output requires an auth file or --auth-env")
    const authOutput = options.authOutput ?? (implicitAuth && auth ? defaultAuthFile : undefined)
    const temp = await mkdtemp(join(tmpdir(), "opencode-ci-"))
    const db = join(temp, "opencode.db")
    try {
      writeStatus(`[host] Initializing OpenCode · directory=${directory} · timeout=${timeoutSeconds}s\n`)
      const opencode = await OpenCode.create({
        database: { path: db }, plugins: [noninteractive],
        log: { level: options.debug ? "debug" : "info", emit: (entry) => writeStatus(renderLog(entry, options.debug)) },
        ...(options.skipProjectConfig ? { config: { project: false } } : {}),
      })
      let authReader: ReturnType<typeof openAuthReader> | undefined
      let seeded = false
      try {
        if (auth) {
          const reader = openAuthReader(db, Object.keys(auth))
          authReader = reader
          // Saving a credential can start provider discovery and refresh, even during seeding.
          currentAuth = () => reader.read(!seeded)
          await seedAuth(opencode.credential, auth, controller.signal)
          seeded = true
        }
        controller.signal.throwIfAborted()
        await waitForPlugins(opencode, directory, controller.signal)
        await task(opencode, directory, controller.signal, deadline)
      } finally {
        try {
          try { await opencode.close() } finally {
            // Preserve rotated tokens even if the task or host shutdown failed.
            if (authReader && seeded) {
              const refreshed = authReader.read()
              mask.auth(refreshed)
              if (authOutput) {
                const inPlace = !options.authEnv && resolve(authOutput) === resolve(options.authFile ?? defaultAuthFile)
                await saveAuth(authOutput, refreshed, document, inPlace)
              }
            }
          }
        } finally {
          currentAuth = undefined
          authReader?.close()
        }
      }
    } finally {
      currentAuth = undefined
      await rm(temp, { recursive: true, force: true })
    }
  } finally {
    clearTimeout(timer)
    process.off("SIGINT", interrupt)
    process.off("SIGTERM", terminate)
  }
}

async function readPromptInput(argument: string, signal: AbortSignal) {
  if (process.stdin.isTTY) return ""
  if (argument.trim() && !process.stdin.readableLength && !process.stdin.readableEnded) {
    // A spawned CLI can inherit a silent pipe. Once any bytes arrive, read to EOF.
    const grace = AbortSignal.timeout(1000)
    try {
      await once(process.stdin, "readable", { signal: AbortSignal.any([signal, grace]) })
    } catch (error) {
      signal.throwIfAborted()
      if (!grace.aborted) throw error
      process.stdin.destroy()
      return ""
    }
  }
  return (await text(addAbortSignal(signal, process.stdin))).trim()
}

async function executeRun(words: string[], options: RunFlags) {
  let prompt = ""
  let errorReported = false
  const progressInterval = Number(options.progressInterval)
  if (!Number.isFinite(progressInterval) || progressInterval < 0 || progressInterval * 1000 > 2_147_483_647)
    throw new Error("--progress-interval must be nonnegative seconds, at most 2147483.647")
  await executeWithHost(options, async (client, directory, signal, deadline) => {
    const files = options.file.map((file) => resolve(directory, file))
    await run(client, {
      format: options.format, writeJson(event) {
        if (event.type === "error") errorReported = true
        mask.writeJson(event)
      },
      directory, model: options.model, variant: options.variant, agent: options.agent, skills: options.skill, files,
      title: options.title, thinking: options.thinking, auto: options.auto, prompt, signal, write, writeStatus,
      progressInterval: progressInterval * 1000, deadline, debug: options.debug,
    })
  }, async (signal) => {
    const argument = words.join(" ")
    const piped = await readPromptInput(argument, signal)
    prompt = [argument, piped].filter(Boolean).join("\n")
    if (!prompt.trim()) throw new Error("Provide a prompt or pipe one through stdin")
  }).catch((error: unknown) => {
    if (options.format === "json" && !errorReported)
      mask.writeJson({ type: "error", timestamp: Date.now(), sessionID: "", parentID: null,
        error: { message: error instanceof Error ? error.message : String(error) } })
    throw error
  })
}

const program = new Command()
  .name("opencode-ci")
  .description("Run OpenCode V2 in CI with subagent output")
  .version(packageJSON.version, "-v, --version")
  .showHelpAfterError()
  .configureOutput({ writeOut: write, writeErr: writeStatus })

const command = program.command("run")
  .description("Run a prompt (or pipe one through stdin)")
  .argument("[prompt...]", "prompt text")
  .addOption(new Option("--format <format>", "output format").choices(["default", "json"]).default("default"))
  .option("--directory <path>", "project directory (default: current directory)")
  .option("-m, --model <provider/model#variant>", "model and optional variant")
  .option("--variant <name>", "model variant")
  .option("--agent <name>", "agent name")
  .option("--skill <id>", "require a skill (repeatable)", collect, [])
  .option("-f, --file <path>", "include a file (repeatable)", collect, [])
  .option("--title <title>", "session title")
  .option("--thinking", "print reasoning blocks")
  .option("--auto", "approve permission requests once")
  .option("--skip-project-config", "skip project and ancestor config discovery, including project plugins")
  .option("--timeout <seconds>", "timeout in seconds", "2700")
  .option("--progress-interval <seconds>", "progress update interval (0 disables)", "30")
  .option("--debug", "include detailed SDK diagnostics and event types")
  .addOption(new Option("--auth-file <path>", "read auth JSON from a file (default: ~/opencode-ci.auth.json if present)").conflicts("authEnv"))
  .addOption(new Option("--auth-env <name>", "read auth JSON from an environment variable").conflicts("authFile"))
  .option("--auth-output <path>", "save refreshed auth JSON to a file (default: update ~/opencode-ci.auth.json when used)")

command.action(async (words: string[], options: RunFlags) => {
  await executeRun(words, options)
})

program.command("models")
  .description("List available models using CI credentials and project configuration")
  .argument("[provider]", "filter by provider ID")
  .option("--json", "print model IDs and names as JSON")
  .option("--directory <path>", "project directory (default: current directory)")
  .option("--skip-project-config", "skip project and ancestor config discovery, including project plugins")
  .option("--timeout <seconds>", "timeout in seconds", "120")
  .option("--debug", "include detailed SDK diagnostics")
  .addOption(new Option("--auth-file <path>", "read auth JSON from a file (default: ~/opencode-ci.auth.json if present)").conflicts("authEnv"))
  .addOption(new Option("--auth-env <name>", "read auth JSON from an environment variable").conflicts("authFile"))
  .option("--auth-output <path>", "save refreshed auth JSON to a file (default: update ~/opencode-ci.auth.json when used)")
  .action(async (provider: string | undefined, options: HostFlags & { json?: boolean }) => {
    await executeWithHost(options, async (client, directory, signal) => {
      write(await listModels(client, { directory, provider, json: options.json, signal }))
    })
  })

const authCommand = program.command("auth").description("Manage auth JSON for CI")

async function writeCredentials(auth: Auth, path?: string) {
  const output = path ? resolve(path) : join(homedir(), "opencode-ci.auth.json")
  mask.auth(auth)
  await saveAuth(output, auth)
  write(`Saved credentials for ${Object.keys(auth).join(", ")} to ${output}\n`)
}

authCommand.command("import")
  .description("Read a native OpenCode auth export from stdin and save active credentials for CI")
  .option("--integration <id>", "integration to import (repeatable)", collect, [])
  .option("--output <path>", "destination JSON file (default: ~/opencode-ci.auth.json, mode 0600)")
  .action(async (options: { integration: string[]; output?: string }) => {
    if (!options.integration.length) throw new Error("--integration is required")
    if (process.stdin.isTTY) throw new Error("Pipe the output of opencode auth export to stdin")
    await writeCredentials(importAuth(await text(process.stdin), options.integration), options.output)
  })

authCommand.command("export")
  .description("Export saved credentials from a local OpenCode database")
  .requiredOption("--db <path>", "OpenCode V2 database path")
  .option("--integration <id>", "integration to export (repeatable)", collect, [])
  .option("--output <path>", "destination JSON file (default: ~/opencode-ci.auth.json, mode 0600)")
  .action(async (options: { db: string; integration: string[]; output?: string }) => {
    if (!options.integration.length) throw new Error("--integration is required")
    const db = resolve(options.db)
    if (!(await stat(db)).isFile()) throw new Error(`Not a database file: ${db}`)
    await writeCredentials(getAuth(db, options.integration), options.output)
  })

try {
  await program.parseAsync(process.argv)
} catch (error) {
  if (cancellation === "SIGINT" || cancellation === "SIGTERM") {
    process.exitCode = cancellation === "SIGINT" ? 130 : 143
  } else if (cancellation === "timeout") {
    writeStatus(`Timed out after ${timeoutSeconds}s\n`)
    process.exitCode = 124
  } else {
    writeStatus(`${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 1
  }
}
