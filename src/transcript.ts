import type { OpenCode } from "@opencode/sdk"

type Usage = Pick<Awaited<ReturnType<OpenCode.Interface["session"]["get"]>>, "tokens" | "cost">
type Event = Record<string, unknown>

export function transcript(
  sessions: ReadonlyMap<string, { parentID?: string; label: string }>,
  write: ((event: Event) => void) | undefined,
  status: (text: string) => void,
) {
  const usage = new Map<string, Usage>()
  const finished = new Set<string>()
  function emit(type: string, sessionID: string, fields: Event) {
    const session = sessions.get(sessionID)
    write?.({ type, timestamp: Date.now(), sessionID, parentID: session?.parentID ?? null, label: session?.label, ...fields })
  }
  function step(sessionID: string, messageID: string, reason: string, data: Partial<Usage>) {
    if (!write || finished.has(messageID)) return
    finished.add(messageID)
    emit("step_finish", sessionID, { part: {
      type: "step-finish", id: `${messageID}:finish`, sessionID, messageID, reason, cost: data.cost, tokens: data.tokens,
    } })
  }
  function summary(rootID: string) {
    if (!usage.size) return
    const tokens = { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }
    let cost = 0
    for (const value of usage.values()) {
      cost += value.cost
      tokens.input += value.tokens.input
      tokens.output += value.tokens.output
      tokens.reasoning += value.tokens.reasoning
      tokens.cache.read += value.tokens.cache.read
      tokens.cache.write += value.tokens.cache.write
    }
    emit("usage", rootID, { tokens, cost, sessions: usage.size })
    status(`[usage] input=${tokens.input} · output=${tokens.output} · reasoning=${tokens.reasoning} · cache read=${tokens.cache.read} write=${tokens.cache.write} · cost=$${cost.toFixed(6)}\n`)
  }
  return { emit, step, summary, usage }
}
