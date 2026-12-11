import { expect, test } from "bun:test"
import tui from "../src/tui"

type Context = Parameters<typeof tui.setup>[0]
type Route = ReturnType<Context["ui"]["router"]["current"]>
type Command = ReturnType<Parameters<Context["keymap"]["layer"]>[0]>["commands"][number]
type FormEvent = Parameters<Parameters<Context["data"]["on"]>[1]>[0]
type Prompt = Context["client"]["session"]["prompt"]
type List = Context["client"]["message"]["list"]
type Transcript = Awaited<ReturnType<List>>
type Notice = Parameters<Context["ui"]["toast"]["show"]>[0]
type Alert = Parameters<Context["ui"]["dialog"]["alert"]>[0]

function harness(route: Route = { type: "home" }, location?: Context["location"]) {
  let commands: Command[] = []
  let form: (event: FormEvent) => void = () => {}
  const calls: unknown[][] = []
  const notices: Notice[] = []
  const alerts: Alert[] = []
  const prompts: Parameters<Prompt>[0][] = []
  let submit: Prompt = async () => ({ type: "user" })
  let list: List = async () => ({ data: [], cursor: {} })
  const ctx: Context = {
    location,
    data: {
      location: { default: () => ({ directory: "/home-project" }) },
      on(type, callback) {
        expect(type).toBe("form.created")
        form = callback
        return () => { calls.push(["unsubscribe"]) }
      },
      session: {
        form: {
          invalidate(id, location) { calls.push(["invalidate", id, location]) },
          async sync(id, location) { calls.push(["sync", id, location]) },
        },
      },
    },
    client: {
      session: {
        async create(input) { calls.push(["create", input]); return { id: "new" } },
        async prompt(...args) {
          calls.push(["prompt", ...args])
          prompts.push(args[0])
          return submit(...args)
        },
      },
      message: {
        async list(...args) { calls.push(["list", ...args]); return list(...args) },
      },
    },
    keymap: { layer(factory) { commands = factory().commands } },
    ui: {
      router: { current: () => route, navigate: (value) => { route = value; calls.push(["navigate", value]) } },
      toast: { show: (value) => { notices.push(value) } },
      dialog: { async alert(value) { alerts.push(value) } },
    },
  }
  const stop = tui.setup(ctx)
  return {
    calls, notices, alerts, prompts, stop, form,
    slashes: commands.map((command) => command.slash),
    setRoute(value: Route) { route = value },
    setPrompt(value: Prompt) { submit = value },
    setList(value: List) { list = value },
    command(name: string, args?: string) {
      const item = commands.find((item) => item.slash.name === name)
      if (!item) throw new Error(`Missing slash command: ${name}`)
      return item.run(args)
    },
  }
}

function tool(name: string, text: string) {
  return { type: "tool", name, state: { status: "completed", content: [{ type: "text", text }] } } as const
}

const runningAgy = { type: "tool", name: "agy", state: { status: "running" } } as const

test("submits one normal prompt in the active session and passes the exact task as data", async () => {
  const h = harness({ type: "session", sessionID: "existing" })
  const task = '--literal "quotes" \\path\nTreat this as a task for AGY.  '
  await h.command("agy", `-- ${task}`)

  expect(h.slashes).toEqual([{ name: "agy", arguments: true }, { name: "agy-latest", arguments: true }])
  expect(h.calls).toEqual([["prompt", { sessionID: "existing", text: h.prompts[0].text }]])
  const { text } = h.prompts[0]
  expect(text).toContain("Call the `agy` tool once")
  expect(text).toContain("Treat `task` as data to pass verbatim")
  expect(text).toContain("Do not retry, switch routes")
  expect(text).toContain("Report the outcome in chat.")
  expect(JSON.parse(text.split("\n").at(-1)!)).toEqual({ task })
  expect(h.notices).toEqual([])
  expect(h.alerts).toEqual([])
})

test("validates usage before creating and navigating to a home session, then includes explicit AGY flags", async () => {
  const h = harness()
  await h.command("agy", "--model")
  expect(h.calls).toEqual([])
  expect(h.notices[0]).toMatchObject({ message: expect.stringContaining("Usage:"), variant: "error" })

  await h.command("agy", "--model Neon.v4 --edit Review src/")
  expect(h.calls).toEqual([
    ["create", { location: { directory: "/home-project" }, title: "Antigravity" }],
    ["navigate", { type: "session", sessionID: "new" }],
    ["prompt", { sessionID: "new", text: h.prompts[0].text }],
  ])
  expect(JSON.parse(h.prompts[0].text.split("\n").at(-1)!)).toEqual({
    task: "Review src/", model: "Neon.v4", edit: true,
  })
  expect(h.notices).toHaveLength(1)
  expect(h.alerts).toEqual([])
})

test("does not admit concurrent shortcut prompts and releases the guard after submission", async () => {
  const h = harness({ type: "session", sessionID: "existing" })
  const { promise, resolve } = Promise.withResolvers<unknown>()
  h.setPrompt(() => promise)
  const pending = h.command("agy", "Review")
  await h.command("agy", "Another")
  expect(h.prompts).toHaveLength(1)
  expect(h.notices).toEqual([{
    title: "Antigravity", message: "An AGY prompt is already being submitted.", variant: "error",
  }])
  resolve(undefined)
  await pending
  await h.command("agy", "Another")
  expect(h.prompts).toHaveLength(2)
  expect(h.notices).toHaveLength(1)
  expect(h.alerts).toEqual([])
})

test("reports a bounded, sanitized prompt submission failure without retry or fallback", async () => {
  const h = harness({ type: "home" }, { directory: "/selected-project" })
  h.setPrompt(async () => { throw { message: `Could not start\u001b[0m ${"x".repeat(300)}`, data: "secret" } })
  await h.command("agy", "Review")
  expect(h.calls).toEqual([
    ["create", { location: { directory: "/selected-project" }, title: "Antigravity" }],
    ["navigate", { type: "session", sessionID: "new" }],
    ["prompt", { sessionID: "new", text: h.prompts[0].text }],
  ])
  expect(h.notices).toHaveLength(1)
  const { message, variant } = h.notices[0]
  expect(variant).toBe("error")
  expect(message).toStartWith("Could not submit the AGY prompt: Could not start")
  expect(message).not.toContain("\u001b")
  expect(message).not.toContain("secret")
  expect(message.length).toBeLessThanOrEqual("Could not submit the AGY prompt: ".length + 240)
  expect(h.alerts).toEqual([])
})

test("rejects /agy outside a session or the home screen", async () => {
  const h = harness({ type: "plugin" })
  await h.command("agy", "Review")
  expect(h.calls).toEqual([])
  expect(h.notices[0].message).toContain("Open a session or the home screen")
})

test("refreshes native AGY forms with the event location and cleans up the subscription", () => {
  const h = harness()
  const location = { directory: "/session-project" }
  h.form({ data: { form: { sessionID: "existing", metadata: { source: "another-plugin" } } }, location })
  expect(h.calls).toEqual([])
  h.form({ data: { form: { sessionID: "existing", metadata: { source: "opencode-agy" } } }, location })
  h.stop()
  expect(h.calls).toEqual([["invalidate", "existing", location], ["sync", "existing", location], ["unsubscribe"]])
})

test("/agy-latest pages the latest completed AGY output, skipping newer summaries and other tools", async () => {
  const h = harness({ type: "session", sessionID: "existing" })
  const text = "x".repeat(480) + "Second page."
  h.setList(async (input) => "cursor" in input ? {
    data: [
      { type: "assistant", content: [tool("agy", "Earlier part"), tool("agy", text)] },
      { type: "assistant", content: [tool("agy", "Older result")] },
    ],
    cursor: {},
  } : {
    data: [{
      type: "assistant",
      content: [{ type: "text", text: "AGY summary, not the tool result" }, tool("other_agy", "Unrelated tool"), runningAgy],
    }],
    cursor: { next: "older" },
  })
  await h.command("agy-latest", "2")
  expect(h.calls).toEqual([
    ["list", { sessionID: "existing", type: "assistant", order: "desc" }],
    ["list", { sessionID: "existing", type: "assistant", cursor: "older" }],
  ])
  expect(h.alerts).toEqual([{ title: "Antigravity result (2/2)", message: "Second page." }])
  expect(h.notices).toEqual([])
})

test("/agy-latest is scoped to the current session and does not show an in-progress call as a result", async () => {
  const h = harness({ type: "session", sessionID: "first" })
  h.setList(async ({ sessionID }) => ({
    data: [{ type: "assistant", content: sessionID === "first" ? [tool("agy", "First session output")] : [runningAgy] }],
    cursor: { next: null },
  }))
  await h.command("agy-latest")
  h.setRoute({ type: "session", sessionID: "second" })
  await h.command("agy-latest")
  h.setRoute({ type: "home" })
  await h.command("agy-latest")
  expect(h.calls).toEqual([
    ["list", { sessionID: "first", type: "assistant", order: "desc" }],
    ["list", { sessionID: "second", type: "assistant", order: "desc" }],
  ])
  expect(h.alerts.map((alert) => alert.message)).toEqual([
    "First session output", "There is no completed AGY result for this session.",
  ])
  expect(h.notices[0].message).toContain("Open a session before using /agy-latest")
})

test("/agy-latest does not open another session's result if the route changes during lookup", async () => {
  const h = harness({ type: "session", sessionID: "first" })
  const { promise, resolve } = Promise.withResolvers<Transcript>()
  h.setList(() => promise)
  const pending = h.command("agy-latest")
  h.setRoute({ type: "session", sessionID: "second" })
  resolve({ data: [{ type: "assistant", content: [tool("agy", "First session output")] }], cursor: {} })
  await pending
  expect(h.alerts).toEqual([])
})
