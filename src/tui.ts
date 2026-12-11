import { parseAgyCommand } from "./command"
import { AGY_PLUGIN_ID, AgyRpc, type AgyRunInput, type AgyRunOutput } from "./rpc"

const ID = AGY_PLUGIN_ID
type Location = { directory: string }
type FormCreated = {
  location?: Location
  data: { form: { sessionID: string; metadata?: { source?: string } } }
}
type Route = { type: "session"; sessionID: string } | { type: "home" | "plugin" }
type Context = {
  location?: Location
  data: {
    location: { default(): Location }
    on(type: "form.created", callback: (event: FormCreated) => void): () => void
    session: {
      get(sessionID: string): { location: Location } | undefined
      form: {
        invalidate(sessionID: string, location?: Location): void
        sync(sessionID: string, location?: Location): Promise<void>
      }
    }
  }
  client: {
    session: {
      create(input: { location: Location; title: string }): Promise<{ id: string }>
      get(input: { sessionID: string }): Promise<{ location: Location }>
    }
    rpc(contract: typeof AgyRpc): {
      run(input: AgyRunInput, options: { location: Location; signal: AbortSignal }): Promise<AgyRunOutput>
    }
  }
  keymap: { layer(factory: () => {
    mode: "global"
    commands: { id: string; title: string; slash: { name: string; arguments?: boolean }; run(input?: string): void | Promise<void> }[]
  }): void }
  ui: {
    router: { current(): Route; navigate(route: { type: "session"; sessionID: string }): void }
    toast: { show(input: { title?: string; message: string; variant?: "success" | "error" | "info" }): void }
    dialog: { alert(input: { title: string; message: string }): Promise<unknown> }
  }
}

function errorMessage(error: unknown): string {
  const message = error instanceof Error
    ? error.message
    : typeof error === "object" && error !== null && "message" in error
      ? error.message
      : undefined
  if (typeof message !== "string") return "An unexpected error occurred."
  const safe = message.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/gu, " ").trim()
  return safe ? safe.slice(0, 240) : "An unexpected error occurred."
}

// Keep each alert bounded even when the output contains long lines.
function pages(text: string): string[] {
  const lines = text.split("\n").flatMap((line) => {
    const parts = line.match(/.{1,60}/gu)
    return parts ?? [""]
  })
  const result: string[] = []
  for (let i = 0; i < lines.length; i += 8) result.push(lines.slice(i, i + 8).join("\n"))
  return result.length ? result : [""]
}

export default {
  id: ID,
  setup(ctx: Context) {
    let active: AbortController | undefined
    let disposed = false
    let result: { sessionID: string; output: AgyRunOutput } | undefined
    const notify = (message: string, variant: "success" | "error" | "info" = "info") => {
      if (!disposed) ctx.ui.toast.show({ title: "Antigravity", message, variant })
    }
    const stopForms = ctx.data.on("form.created", (event) => {
      const { form } = event.data
      if (form.metadata?.source !== ID) return
      ctx.data.session.form.invalidate(form.sessionID, event.location)
      void ctx.data.session.form.sync(form.sessionID, event.location).catch(() => undefined)
    })
    ctx.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "agy.run",
          title: "Run an Antigravity task",
          slash: { name: "agy", arguments: true },
          async run(args) {
            if (active) return notify("An AGY task is already running. Use /agy-cancel to stop it.")
            let input: ReturnType<typeof parseAgyCommand>
            try {
              input = parseAgyCommand(`/agy ${args ?? ""}`)
            } catch (error) {
              return notify(error instanceof Error ? error.message : String(error), "error")
            }
            const route = ctx.ui.router.current()
            if (route.type === "plugin") return notify("Open a session or the home screen before starting AGY.", "error")
            const controller = new AbortController()
            active = controller
            try {
              let sessionID: string
              let location: Location
              if (route.type === "session") {
                sessionID = route.sessionID
                location = (ctx.data.session.get(sessionID) ?? await ctx.client.session.get({ sessionID })).location
              } else {
                location = ctx.location ?? ctx.data.location.default()
                sessionID = (await ctx.client.session.create({ location, title: "Antigravity" })).id
                if (!controller.signal.aborted && !disposed) ctx.ui.router.navigate({ type: "session", sessionID })
              }
              if (controller.signal.aborted || disposed) return
              const output = await ctx.client.rpc(AgyRpc).run({ sessionID, ...input }, { location, signal: controller.signal })
              if (controller.signal.aborted) return notify("AGY task cancelled.")
              result = { sessionID, output }
              notify(output.ok ? "AGY finished. Use /agy-result to read the result." : "AGY stopped. Use /agy-result to read the result.", output.ok ? "success" : "error")
            } catch (error) {
              notify(controller.signal.aborted ? "AGY task cancelled." : `AGY could not finish: ${errorMessage(error)}`, controller.signal.aborted ? "info" : "error")
            } finally {
              if (active === controller) active = undefined
            }
          },
        },
        {
          id: "agy.cancel",
          title: "Cancel the Antigravity task",
          slash: { name: "agy-cancel" },
          run() {
            if (!active) return notify("No AGY task is running.")
            active.abort()
            notify("Cancelling AGY…")
          },
        },
        {
          id: "agy.result",
          title: "Read the Antigravity result",
          slash: { name: "agy-result", arguments: true },
          async run(args) {
            if (active) return notify("Wait for the AGY task to finish before viewing its result.")
            const route = ctx.ui.router.current()
            if (!result || route.type !== "session" || route.sessionID !== result.sessionID) {
              return notify("There is no AGY result for this session.")
            }
            const chunks = pages(result.output.text || "(No output)")
            const page = args?.trim() || "1"
            if (!/^[1-9]\d*$/u.test(page) || !Number.isSafeInteger(Number(page)) || Number(page) > chunks.length) {
              return notify(`Choose a page from 1 to ${chunks.length}: /agy-result [PAGE]`, "error")
            }
            const index = Number(page) - 1
            await ctx.ui.dialog.alert({ title: `Antigravity result (${index + 1}/${chunks.length})`, message: chunks[index] })
          },
        },
      ],
    }))
    return () => {
      disposed = true
      active?.abort()
      stopForms()
    }
  },
}
