import { expect, test } from "bun:test"
import plugin, { makeAgyPlugin } from "../src/index"
import { AgyRpc } from "../src/rpc"

type Context = Parameters<typeof plugin.setup>[0]
type Tool = Parameters<Parameters<Parameters<Context["tool"]["transform"]>[0]>[0]["add"]>[0]
type Run = NonNullable<Parameters<typeof makeAgyPlugin>[0]>
type ManualRun = Parameters<Context["rpc"]["register"]>[1]["run"]
type SessionForm = Context["session"]["form"]
type Key = Parameters<SessionForm["get"]>[0]
type Created = Parameters<SessionForm["create"]>[0]
type State = Awaited<ReturnType<SessionForm["get"]>>["state"]
type Event = ReturnType<Context["event"]["subscribe"]> extends AsyncIterable<infer E> ? E : never

const answered = (answer: Record<string, unknown>): State => ({ status: "answered", answer })
const pending: State = { status: "pending" }
const callContext = (signal = new AbortController().signal) => ({
  sessionID: "parent",
  agent: "orchestrator",
  messageID: "assistant",
  id: "call",
  signal,
})

async function setup(input: {
  run: Run
  options?: Context["options"]
  denyPolicy?: boolean
  create?(entry: Created): void
  reply?(key: Key, ordinal: number, emit: (event: Event) => void): State
}) {
  let tool!: Tool
  let manualRun!: ManualRun
  let turn = "user-1"
  const approvals: Parameters<Context["permission"]["assert"]>[0][] = []
  const created: Created[] = []
  const closed: Key[] = []
  const streams: AbortSignal[] = []
  const order: string[] = []
  const listeners = new Set<(event: Event) => void>()
  const emit = (event: Event) => { for (const listener of listeners) listener(event) }
  const instance = makeAgyPlugin(input.run)
  await instance.setup({
    location: { directory: "/project" },
    ...(input.options ? { options: input.options } : {}),
    rpc: { async register(definition, handlers) {
      expect(definition).toBe(AgyRpc)
      manualRun = handlers.run
    } },
    tool: { async transform(fn) { fn({ add: (value) => { tool = value } }) } },
    session: {
      async get({ sessionID }) {
        return {
          location: { directory: sessionID === "other-project" ? "/other-project" : "/project" },
          parentID: sessionID === "child" ? "parent" : undefined,
        }
      },
      async context() {
        return [{ id: "previous", type: "user" }, { id: turn, type: "user" }, { id: "assistant", type: "assistant" }]
      },
      form: {
        async create(entry) {
          order.push("form")
          created.push(entry)
          input.create?.(entry)
        },
        async get(key) {
          const ordinal = created.findIndex((entry) => entry.id === key.formID) + 1
          return { state: input.reply?.(key, ordinal, emit) ?? pending }
        },
        async cancel(key) { closed.push(key) },
      },
    },
    event: {
      async *subscribe({ signal }) {
        streams.push(signal)
        const queue: Event[] = []
        let wake: (() => void) | undefined
        const stop = () => wake?.()
        const push = (event: Event) => {
          queue.push(event)
          wake?.()
        }
        listeners.add(push)
        signal.addEventListener("abort", stop, { once: true })
        try {
          while (!signal.aborted) {
            const next = queue.shift()
            if (next) yield next
            else await new Promise<void>((resolve) => { wake = resolve })
          }
        } finally {
          listeners.delete(push)
          signal.removeEventListener("abort", stop)
        }
      },
    },
    permission: {
      async assert(request) {
        order.push("policy")
        approvals.push(request)
        if (input.denyPolicy) throw new Error("test: approval denied")
      },
    },
  })
  return { tool, manualRun, approvals, created, closed, streams, order, newTurn: () => { turn = "user-2" } }
}

test("manual RPC runs ACP directly after confirmation and returns the answer", async () => {
  let launched = false
  const state = await setup({
    async run(task, options) {
      launched = true
      expect(task).toEqual({ task: "Review checkout", model: "gemini-4-neon-high", edit: false })
      expect(options.cwd).toBe("/project")
      const answer = await options.onQuestion({
        message: "Which layout?",
        schema: { type: "object", properties: { layout: { type: "string", enum: ["one-page", "steps"] } } },
      }, options.signal!)
      expect(answer).toEqual({ layout: "steps" })
      return { ok: true, text: "Use two steps.\nKeep both steps short." }
    },
    reply(_key, ordinal) {
      if (ordinal === 1) {
        expect(launched).toBe(false)
        return answered({ decision: "launch" })
      }
      return answered({ answer_0: "1" })
    },
  })
  const result = await state.manualRun({
    sessionID: "parent", task: "Review checkout", model: "gemini-4-neon-high", edit: false,
  }, { signal: AbortSignal.timeout(1_000) })
  expect(result).toEqual({ ok: true, text: "Use two steps.\nKeep both steps short." })
  expect(state.approvals).toEqual([{ sessionID: "parent", action: "agy", resources: ["plan"], save: [] }])
  expect(state.created.map(({ sessionID, metadata }) => ({ sessionID, source: metadata.source }))).toEqual([
    { sessionID: "parent", source: plugin.id }, { sessionID: "parent", source: plugin.id },
  ])
})

test("manual RPC respects denial, session scope, and cancellation without launching AGY", async () => {
  const denied = await setup({
    denyPolicy: true,
    async run() { throw new Error("Unexpected AGY launch") },
  })
  const signal = AbortSignal.timeout(1_000)
  for (const sessionID of ["other-project", "child"]) {
    expect((await denied.manualRun({ sessionID, task: "Review" }, { signal })).ok).toBe(false)
  }
  expect(denied.approvals).toEqual([])
  await expect(denied.manualRun({ sessionID: "parent", task: "Review" }, { signal })).rejects.toThrow("approval denied")
  expect(denied.created).toEqual([])

  const controller = new AbortController()
  const cancelled = await setup({
    async run() { throw new Error("Unexpected AGY launch") },
    create() { controller.abort() },
  })
  const outcome = await cancelled.manualRun({ sessionID: "parent", task: "Review" }, { signal: controller.signal })
  expect(outcome.ok).toBe(false)
  expect(cancelled.closed).toEqual([{ formID: cancelled.created[0].id, sessionID: "parent" }])
})

test("the direct model tool waits for launch after policy and uses only the configured executable", async () => {
  let launches = 0
  const state = await setup({
    options: { executable: "/opt/antigravity/agy" },
    async run(task, options) {
      launches++
      expect(task).toEqual({ task: "Review the checkout\nOnly src/checkout.ts", model: "gemini-4-neon-high" })
      expect(options.executable).toBe("/opt/antigravity/agy")
      expect(options.cwd).toBe("/project")
      return { ok: false, text: "Test failure" }
    },
    reply({ sessionID, formID }, _, emit) {
      expect(launches).toBe(0)
      emit({ type: "form.replied", data: { id: formID, sessionID: "other", answer: { decision: "launch" } } })
      emit({ type: "form.replied", data: { id: "frm_unrelated", sessionID, answer: { decision: "deny" } } })
      emit({ type: "form.replied", data: { id: formID, sessionID, answer: { decision: "launch" } } })
      return pending
    },
  })
  expect(state.tool.name).toBe("agy")
  expect(state.tool.options).toEqual({ codemode: false })
  expect(state.tool.description).toContain("explicitly requests AGY")
  expect(state.tool.input).toMatchObject({ additionalProperties: false, required: ["task"] })
  expect(Object.keys((state.tool.input as { properties: object }).properties)).toEqual(["task", "model", "edit"])
  expect(await state.tool.execute({
    task: "\x1b[31mReview\x1b[0m the check\u202eout\nOnly src/\x07checkout.ts",
    model: "gemini-4-neon-high",
  }, callContext())).toEqual({ content: "Test failure\nAGY failed. Do not retry automatically." })
  expect(launches).toBe(1)
  expect(state.order).toEqual(["policy", "form"])
  expect(state.approvals).toEqual([{
    sessionID: "parent", agent: "orchestrator", source: { type: "tool", messageID: "assistant", id: "call" },
    action: "agy", resources: ["plan"], save: [],
  }])
  expect(state.created[0]).toMatchObject({
    title: "Launch Antigravity ACP (plan mode)?",
    metadata: { source: plugin.id },
  })
  expect(state.created[0].fields).toEqual([{
    key: "decision", required: true, type: "string", title: "Cancel or launch once",
    description: "Model: gemini-4-neon-high\n\nReview the checkout\nOnly src/checkout.ts",
    options: [{ value: "deny", label: "Cancel" }, { value: "launch", label: "Launch once" }],
  }])
  expect(state.closed).toEqual([])
  expect(state.streams.every((stream) => stream.aborted)).toBe(true)
})

test("denied or malformed launch answers cannot call AGY, and the same turn cannot retry", async () => {
  let launches = 0
  const state = await setup({
    async run() {
      launches++
      return { ok: true, text: "Unexpected" }
    },
    reply(_key, ordinal) { return ordinal === 1 ? answered({ decision: "deny" }) : answered({}) },
  })
  const execute = () => state.tool.execute({ task: "Review checkout", edit: true }, callContext())
  expect((await execute()).content).toContain("launch was not approved")
  expect((await execute()).content).toContain("at most one delegation per user turn")
  state.newTurn()
  expect((await execute()).content).toContain("launch was not approved")
  expect(launches).toBe(0)
  expect(state.created.map(({ title }) => title)).toEqual([
    "Launch Antigravity ACP (review mode)?", "Launch Antigravity ACP (review mode)?",
  ])
  expect(state.approvals.map(({ resources }) => resources)).toEqual([["edit"], ["edit"]])
})

test("closing the parent turn cancels its pending launch form without calling AGY", async () => {
  const parent = new AbortController()
  const state = await setup({
    async run() { throw new Error("Unexpected AGY launch") },
    create() { parent.abort() },
  })
  expect((await state.tool.execute({ task: "Review checkout" }, callContext(parent.signal))).content)
    .toContain("launch was not approved")
  expect(state.closed).toEqual([{ formID: state.created[0].id, sessionID: "parent" }])
  expect(state.streams.map((stream) => stream.aborted)).toEqual([true])
})

test("launch refuses recognizable credentials and tasks too long to show in full", async () => {
  const invalid = [
    "Use password: not-for-antigravity",
    "Use pass\u200bword: not-for-antigravity",
    "Use https://user:password@example.com",
    "A".repeat(3_001),
  ]
  for (const task of invalid) {
    const state = await setup({ async run() { throw new Error("Unexpected AGY launch") } })
    const result = await state.tool.execute({ task }, callContext())
    expect(result.content).toContain("could not be safely shown in full")
    expect(result.content).not.toContain(task)
    expect(result.content).not.toContain("not-for-antigravity")
    expect(state.created).toEqual([])
  }
})

test("AGY action approvals, denials, question answers and cancellation stay within the same ACP turn", async () => {
  const request = new AbortController()
  const permission = {
    title: "Edit checkout",
    details: "path: /project/ui/checkout.tsx",
    options: [
      { id: "once", kind: "allow_once", label: "Once" },
      { id: "permanent", kind: "allow_always", label: "Always" },
      { id: "reject", kind: "reject_once", label: "Deny" },
    ],
  }
  const state = await setup({
    async run(task, options) {
      expect(task.task).toBe("Design checkout only")
      expect(options.cwd).toBe("/project")
      expect(options.executable).toBeUndefined()
      expect(await options.onPermission(permission, request.signal)).toBe("once")
      expect(await options.onPermission(permission, request.signal)).toBe("reject")
      expect(await options.onPermission({ ...permission, details: "X".repeat(3_001) }, request.signal)).toBeUndefined()
      expect(await options.onQuestion({
        message: "Which layout?",
        schema: { type: "object", properties: { layout: { type: "string", enum: ["one-page", "steps"] } }, required: ["layout"] },
      }, request.signal)).toEqual({ layout: "steps" })
      const question = {
        message: "Choose a theme",
        schema: { type: "object", properties: { theme: { type: "string" } } },
      }
      expect(await options.onQuestion(question, request.signal)).toBeUndefined()
      expect(await options.onQuestion(question, request.signal)).toBeUndefined()
      return { ok: true, text: "Done" }
    },
    reply({ sessionID, formID }, ordinal, emit) {
      // Durable answers cover a reply that already happened (no event is sent).
      if (ordinal === 1) return answered({ decision: "launch" })
      if (ordinal === 2) return answered({ decision: "allow" })
      if (ordinal === 3) return answered({ decision: "deny" })
      if (ordinal === 4) {
        emit({ type: "form.replied", data: { id: formID, sessionID: "other", answer: { answer_0: "0" } } })
        emit({ type: "form.replied", data: { id: formID, sessionID, answer: { answer_0: "1" } } })
      }
      if (ordinal === 5) emit({ type: "form.cancelled", data: { id: formID, sessionID } })
      if (ordinal === 6) request.abort()
      return pending
    },
  })
  expect(await state.tool.execute({ task: "Design checkout only", edit: true }, callContext())).toEqual({ content: "Done" })
  expect(state.created[1].fields[0]).toMatchObject({
    description: "Edit checkout\npath: /project/ui/checkout.tsx",
    options: [{ value: "deny" }, { value: "allow" }],
  })
  expect(state.created).toHaveLength(6)
  expect(state.closed).toEqual([{ formID: state.created[5].id, sessionID: "parent" }])
  expect(state.created.every((entry) => entry.metadata.source === plugin.id)).toBe(true)
  expect(state.streams.every((stream) => stream.aborted)).toBe(true)
})

test("policy denial happens before native forms and reserves only the latest parent user turn", async () => {
  const { tool, approvals, created, newTurn } = await setup({
    denyPolicy: true,
    async run() { throw new Error("Unexpected AGY launch") },
  })
  const context = callContext()
  const call = () => tool.execute({ task: "Review UI" }, context)
  const results = await Promise.allSettled([call(), call()])
  expect(results.filter((result) => result.status === "rejected")).toHaveLength(1)
  expect(results.find((result) => result.status === "fulfilled")?.value.content).toContain("Do not retry")
  expect(approvals.map(({ action, resources }) => `${action}:${resources[0]}`)).toEqual(["agy:plan"])
  const child = await tool.execute({ task: "Review UI" }, { ...context, sessionID: "child" })
  expect(child.content).toContain("parent session")
  newTurn()
  await expect(call()).rejects.toThrow("approval denied")
  expect(approvals).toHaveLength(2)
  expect(created).toEqual([])
})
