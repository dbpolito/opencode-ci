import type { OpenCode } from "@opencode/sdk"
import { setTimeout as delay } from "node:timers/promises"

type Client = Pick<OpenCode.Interface, "experimental" | "session">
export type Job = Awaited<ReturnType<Client["experimental"]["job"]["list"]>>[number]

// The runner owns a fresh session tree. A completed job may enqueue another turn
// after session.wait() has already returned for the original prompt.
export async function waitForJobs(
  client: Client, sessionID: string, signal: AbortSignal,
  sessions: ReadonlyMap<string, unknown>, register: (job: Job) => void,
  waiting: (jobs: Job[]) => void, discover: (id: string) => Promise<void>,
) {
  let grace: number | undefined
  let shown = ""
  let verifiedCount = 0
  while (true) {
    const jobs = await client.experimental.job.list({ sessionID, descendants: true }, { signal })
    for (const job of jobs) register(job)
    // Completed jobs stay listed until the SDK acknowledges their notification.
    const pending = jobs.filter(job => !(job.kind === "shell" && job.persistent))
    const key = pending.map(job => job.id).sort().join(",")
    if (key && key !== shown) waiting(pending)
    shown = key
    if (!pending.length) {
      const inboxes = await Promise.all([...sessions.keys()].map(id => client.session.inbox.list({ sessionID: id }, { signal })))
      const active = await client.session.active({ signal })
      if (!Object.keys(active).some(id => sessions.has(id))) {
        // An inbox item queued without resume may never wake the session.
        grace ??= Date.now() + 2000
        if (!inboxes.some(items => items.length) || Date.now() >= grace) {
          if (verifiedCount === sessions.size) return
          // A follow-up can launch new work while we wait for a descendant.
          // Discover the whole tree and repeat all three checks after waiting.
          for (const id of sessions.keys()) {
            await client.experimental.session.wait({ sessionID: id }, { signal })
            await discover(id)
          }
          verifiedCount = sessions.size
          continue
        }
      } else grace = undefined
    } else grace = undefined
    verifiedCount = 0
    await delay(200, undefined, { signal })
  }
}

export async function stopJobs(client: Client, sessionID: string, cancel: boolean, warn: (message: string) => void) {
  const signal = AbortSignal.timeout(5000)
  const jobs = await client.experimental.job.list({ sessionID, descendants: true }, { signal }).catch(() => {
    warn("[run] Could not check remaining background jobs\n")
    return []
  })
  await Promise.all(jobs.map(async job => {
    if (job.status !== "running") return
    if (!cancel && !(job.kind === "shell" && job.persistent)) return
    try {
      if (job.kind === "subagent") await client.session.interrupt({ sessionID: job.childSessionID }, { signal })
      else if (job.kind === "shell" || job.kind === "codemode")
        await client.experimental.job.cancel({ id: job.id, quiet: true }, { signal })
      else warn(`[run] Cannot cancel ${job.kind} job ${job.id}\n`)
    } catch {
      warn(`[run] Could not stop ${job.kind} job ${job.id}\n`)
    }
  }))
}
