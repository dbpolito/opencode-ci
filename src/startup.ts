import { setTimeout } from "node:timers/promises"
import type { OpenCode } from "@opencode/sdk"

// Match OpenCode's one-shot CLI: a cold location initially lists no plugins.
export async function waitForPlugins(client: Pick<OpenCode.Interface, "plugin">, directory: string, signal?: AbortSignal) {
  const deadline = Date.now() + 5_000
  const location = { directory }
  while (true) {
    const plugins = await client.plugin.list({ location }, { signal })
    if (plugins.data.length || Date.now() >= deadline) return
    await setTimeout(25, undefined, { signal })
  }
}
