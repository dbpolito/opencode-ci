import { expect, test } from "bun:test"
import type { Job } from "../src/jobs"
import { assistant, fixture } from "./helpers"

const child = {
  id: "job", sessionID: "root", kind: "subagent", status: "running", time: { started: 1 },
  agent: "general", childSessionID: "child", description: "Check changes",
} satisfies Job
const shell = {
  id: "shell", sessionID: "root", kind: "shell", status: "running", time: { started: 1 },
  shellID: "shell_1", command: "test", persistent: true,
} satisfies Job

test("waits for queued follow-up turns and recovers a child known only from the job list", async () => {
  const f = fixture()
  f.client.experimental.job.list.mockResolvedValueOnce([child, shell]).mockResolvedValue([shell])
  f.client.session.inbox.list.mockResolvedValueOnce([{}])
  f.client.session.active.mockResolvedValueOnce({}).mockResolvedValueOnce({ root: { type: "running" } })
    .mockImplementation(async () => {
      f.messages.set("child", [assistant("child_msg", { type: "text", text: "Late response" })])
      return {}
    })
  await f.execute()
  expect(f.client.experimental.job.list.mock.calls[0]?.[0]).toEqual({ sessionID: "root", descendants: true })
  expect(f.output.join("")).toContain("Waiting for 1 background job")
  expect(f.output.join("")).toContain("Late response")
  expect(f.client.experimental.job.cancel.mock.calls[0]?.[0]).toEqual({ id: "shell", quiet: true })
})

test("waits for completion acknowledgement and rechecks the root after follow-up delivery", async () => {
  const f = fixture()
  const finished = { ...shell, persistent: false, status: "completed" as const }
  f.client.experimental.job.list.mockResolvedValueOnce([finished]).mockResolvedValueOnce([finished])
    .mockResolvedValueOnce([]).mockResolvedValueOnce([finished])
  f.client.experimental.session.wait.mockImplementation(async () => {
    if (f.client.experimental.job.list.mock.calls.length >= 5)
      f.messages.set("root", [assistant("late", { type: "text", text: "after notification" })])
  })
  await f.execute()
  expect(f.output.join("")).toContain("after notification")
})

test("JSON failures identify the originating nested session for live and recovered failures", async () => {
  for (const mode of ["live", "message", "outcome"]) {
    const f = fixture({ format: "json", writeStatus: () => {} })
    f.sessions.set("child", { id: "child", parentID: "root" })
    f.sessions.set("nested", { id: "nested", parentID: "child", title: "Nested", outcome: "failed" })
    if (mode === "live") f.events.push(
      { type: "session.created", data: { sessionID: "child", parentID: "root" } },
      { type: "session.created", data: { sessionID: "nested", parentID: "child", title: "Nested" } },
      { type: "session.execution.failed", data: { sessionID: "nested", error: { message: "failed" } } },
    )
    if (mode === "message") f.messages.set("nested", [Object.assign(assistant("msg"), { error: { message: "failed" } })])
    await expect(f.execute()).rejects.toThrow("failed")
    const error = f.output.map(line => JSON.parse(line)).find(record => record.type === "error")
    expect(error).toMatchObject({ sessionID: "nested", parentID: "child", label: "Nested" })
  }
})

test("aborting background waits interrupts children and cancels shell jobs", async () => {
  const controller = new AbortController()
  const f = fixture({ signal: controller.signal })
  f.client.experimental.job.list.mockImplementation(async () => {
    controller.abort(new Error("cancel jobs"))
    return [child, { ...shell, persistent: false }]
  })
  await expect(f.execute()).rejects.toThrow()
  expect(f.client.session.interrupt.mock.calls.map(([input]) => input.sessionID)).toEqual(["root", "child"])
  expect(f.client.experimental.job.cancel).toHaveBeenCalledTimes(1)
})

test("replays nested job descendants even when session-created events were missed", async () => {
  const f = fixture({ format: "json", writeStatus: () => {} })
  const nested = { ...child, id: "nested", sessionID: "child", childSessionID: "grandchild", description: "Nested" }
  f.client.experimental.job.list.mockResolvedValueOnce([
    { ...child, status: "completed" }, { ...nested, status: "completed" },
  ])
  f.messages.set("grandchild", [assistant("nested_msg", { type: "text", text: "nested answer" })])
  await f.execute()
  const reply = f.output.map(line => JSON.parse(line)).find(event => event.part?.text === "nested answer")
  expect(reply).toMatchObject({ type: "text", sessionID: "grandchild", parentID: "child", label: "Nested" })
})

test("JSON lines include job-discovered children, steps, tools, retries and cumulative usage once", async () => {
  const status: string[] = []
  const f = fixture({ format: "json", writeStatus: text => status.push(text) })
  const data = { sessionID: "child", assistantMessageID: "child_msg" }
  const tokens = { input: 10, output: 2, reasoning: 1, cache: { read: 3, write: 4 } }
  f.events.push(
    { type: "experimental.job.updated", data: { info: child } },
    { type: "session.step.started", data: { ...data, agent: "general", model: { id: "test" } } },
    { type: "session.retry.scheduled", data: { ...data, attempt: 1, at: Date.now() } },
    { type: "session.text.ended", data: { ...data, ordinal: 0, text: "first\nsecond" } },
    { type: "session.reasoning.ended", data: { ...data, ordinal: 0, text: "hidden" } },
    { type: "session.tool.input.started", data: { ...data, id: "call", name: "read" } },
    { type: "session.tool.called", data: { ...data, id: "call", input: { path: "example" } } },
    { type: "session.tool.success", data: { ...data, id: "call", content: [{ type: "text", text: "result" }] } },
    { type: "session.step.ended", data: { ...data, finish: "stop", tokens, cost: 0.25 } },
    ...["root", "child", "child"].map(sessionID => ({ type: "session.usage.updated", data: { sessionID, tokens, cost: 0.25 } })),
  )
  f.messages.set("child", [assistant("child_msg", { type: "text", text: "first\nsecond" })])
  await f.execute()
  const records = f.output.map(line => JSON.parse(line))
  const children = records.filter(record => record.sessionID === "child")
  expect(children.map(record => record.type)).toEqual(["step_start", "retry", "text", "tool_use", "step_finish"])
  expect(children.every(record => record.parentID === "root" && record.label === child.description)).toBe(true)
  expect(children[3].part.state.output).toBe("result")
  expect(records.at(-1)).toMatchObject({ type: "usage", sessions: 2, cost: 0.5, tokens: { input: 20, cache: { read: 6 } } })
  expect(status.join("")).toContain("cost=$0.500000")
})
