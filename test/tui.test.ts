import { expect, test } from "bun:test"

const { default: tui } = await import("../src/tui")

function harness(route: { type: "home" } | { type: "session"; sessionID: string } | { type: "plugin" } = { type: "home" }) {
  let commands: any[] = []
  let form: (event: any) => void = () => {}
  const calls: any[] = []
  const notices: string[] = []
  const alerts: any[] = []
  let run: (input: any, options: any) => Promise<any> = async () => ({ ok: true, text: "Done" })
  const ctx: Parameters<typeof tui.setup>[0] = {
    data: {
      location: { default: () => ({ directory: "/home-project" }) },
      on(_type, callback) { form = callback; return () => { calls.push("unsubscribe") } },
      session: {
        get: () => ({ location: { directory: "/session-project" } }),
        form: {
          invalidate(id, location) { calls.push(["invalidate", id, location]) },
          async sync(id, location) { calls.push(["sync", id, location]) },
        },
      },
    },
    client: {
      session: {
        async create(input) { calls.push(["create", input]); return { id: "new" } },
        async get() { throw new Error("missing") },
      },
      rpc() { return { run: (input, options) => { calls.push(["run", input, options]); return run(input, options) } } },
    },
    keymap: { layer(factory) { commands = factory().commands } },
    ui: {
      router: { current: () => route, navigate: (value) => { route = value; calls.push(["navigate", value]) } },
      toast: { show: ({ message }) => { notices.push(message) } },
      dialog: { async alert(value) { alerts.push(value) } },
    },
  }
  const stop = tui.setup(ctx)
  return {
    calls, notices, alerts, stop, form,
    setRoute(value: typeof route) { route = value },
    setRun(value: typeof run) { run = value },
    command(name: string, args?: string) { return commands.find((item) => item.slash.name === name).run(args) },
  }
}

test("validates before creating a session and starts native RPC from home", async () => {
  const h = harness()
  await h.command("agy", "--model")
  expect(h.calls).toEqual([])
  expect(h.notices[0]).toContain("Usage:")
  await h.command("agy", "--model neon --edit Review UI")
  expect(h.calls[0]).toEqual(["create", { location: { directory: "/home-project" }, title: "Antigravity" }])
  expect(h.calls[1]).toEqual(["navigate", { type: "session", sessionID: "new" }])
  expect(h.calls[2][1]).toEqual({ sessionID: "new", model: "neon", edit: true, task: "Review UI" })
  expect(h.calls[2][2].location).toEqual({ directory: "/home-project" })
  expect(h.alerts).toEqual([])
  await h.command("agy-result")
  expect(h.alerts[0].message).toBe("Done")
})

test("uses the session location, cancels, and cleans up form subscription", async () => {
  const h = harness({ type: "session", sessionID: "existing" })
  let signal!: AbortSignal
  h.setRun(async (_input, options) => {
    signal = options.signal
    return await new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(new Error("aborted"))))
  })
  const pending = h.command("agy", "Review")
  expect(h.calls[0][2].location).toEqual({ directory: "/session-project" })
  await h.command("agy", "Another")
  expect(h.notices[0]).toContain("already running")
  await h.command("agy-result")
  expect(h.alerts).toEqual([])
  expect(h.notices.at(-1)).toContain("Wait")
  await h.command("agy-cancel")
  await pending
  expect(signal.aborted).toBe(true)
  expect(h.notices.at(-1)).toContain("cancelled")
  h.form({ data: { form: { sessionID: "existing", metadata: { source: "opencode-agy" } } }, location: { directory: "/session-project" } })
  expect(h.calls.slice(-2).map((call) => call[0])).toEqual(["invalidate", "sync"])
  h.stop()
  expect(h.calls.at(-1)).toBe("unsubscribe")
})

test("keeps long results accessible in bounded pages and rejects plugin routes", async () => {
  const blocked = harness({ type: "plugin" })
  await blocked.command("agy", "Review")
  expect(blocked.calls).toEqual([])
  const h = harness()
  h.setRun(async () => ({ ok: true, text: "x".repeat(1200) }))
  await h.command("agy", "Review")
  await h.command("agy-result")
  expect(h.alerts).toHaveLength(1)
  expect(h.alerts[0].title).toBe("Antigravity result (1/3)")
  await h.command("agy-result", "2")
  await h.command("agy-result", "3")
  expect(h.alerts.map((alert) => alert.message.replaceAll("\n", "")).join("")).toBe("x".repeat(1200))
  await h.command("agy-result", "0")
  await h.command("agy-result", "4")
  expect(h.alerts).toHaveLength(3)
  expect(h.notices.at(-1)).toContain("1 to 3")
  h.setRoute({ type: "session", sessionID: "other" })
  await h.command("agy-result")
  expect(h.alerts).toHaveLength(3)
  expect(h.notices.at(-1)).toContain("no AGY result for this session")
  h.setRoute({ type: "session", sessionID: "new" })
  await h.command("agy-result", "2")
  expect(h.alerts.at(-1).title).toBe("Antigravity result (2/3)")
})

test("shows a bounded, sanitized RPC error message without exposing other data", async () => {
  const h = harness()
  h.setRun(async () => { throw { type: "rpc.internal", message: `Could not start\u001b[0m ${"x".repeat(300)}`, data: "secret" } })
  await h.command("agy", "Review")
  expect(h.notices.at(-1)).toContain("Could not start")
  expect(h.notices.at(-1)).not.toContain("\u001b")
  expect(h.notices.at(-1)).not.toContain("secret")
  expect(h.notices.at(-1)!.length).toBeLessThanOrEqual("AGY could not finish: ".length + 240)
  h.setRun(async () => { throw { data: "secret" } })
  await h.command("agy", "Review")
  expect(h.notices.at(-1)).toBe("AGY could not finish: An unexpected error occurred.")
})
