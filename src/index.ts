import { randomUUID } from "node:crypto"
import { stripVTControlCharacters } from "node:util"
import { runAgyAcp, type AgyTask } from "./acp"
import { permissionForm, questionForm, type Form, type FormAnswer } from "./forms"
import { AGY_PLUGIN_ID, AgyRpc, MAX_LAUNCH_TASK, type AgyRunInput, type AgyRunOutput } from "./rpc"

const FORM_TIMEOUT = 5 * 60_000
const MODEL_SLUG = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u
// Defense in depth for obvious credentials. The tool must not be given secrets
// in the first place; arbitrary secrets cannot be detected from text alone.
const CREDENTIAL = /(?:-----BEGIN[^-\n]*PRIVATE KEY-----|\bBearer\s+[\w./+=-]+|\b[a-z][a-z0-9+.-]*:\/\/[^/\s@]+@|\b(?:password|passwd|passphrase|secret|credentials?|api[\s_-]*key|(?:access|refresh|auth)[\s_-]*token|token|authorization)\b["']?\s*[:=]\s*\S|\b(?:gh[pousr]_|github_pat_|sk-(?:proj-)?|xox[baprs]-)[\w-]{12,}|\b(?:AKIA|ASIA)[A-Z0-9]{16}\b|\beyJ[\w-]+\.[\w-]+\.[\w-]+\b)/iu

type FormEvent =
  | { type: "form.replied"; data: { id: string; sessionID: string; answer: FormAnswer } }
  | { type: "form.cancelled"; data: { id: string; sessionID: string } }
type FormKey = { sessionID: string; formID: string }
type FormState = { status: "pending" | "cancelled" } | { status: "answered"; answer: FormAnswer }
type Session = { parentID?: string; location: { directory: string } }
type ToolSource = { type: "tool"; messageID: string; id: string }

type ToolContext = {
  sessionID: string
  agent: string
  messageID: string
  id: string
  signal: AbortSignal
  progress?(input: { status: string }): Promise<void>
}
type PluginContext = {
  location: { directory: string }
  options?: { executable?: string }
  rpc: {
    register(definition: typeof AgyRpc, handlers: {
      run(input: AgyRunInput, context: { signal: AbortSignal }): Promise<AgyRunOutput>
    }): Promise<unknown>
  }
  tool: {
    transform(callback: (editor: { add(definition: {
      name: string
      description: string
      input: object
      options: { codemode: boolean }
      execute(input: AgyTask, context: ToolContext): Promise<{ content: string }>
    }): void }) => void): Promise<unknown>
  }
  session: {
    get(input: { sessionID: string }): Promise<Session>
    context(input: { sessionID: string }): Promise<readonly { id: string; type: string }[]>
    form: {
      create(input: Form & { id: string; sessionID: string; metadata: { source: string } }): Promise<unknown>
      get(input: FormKey): Promise<{ state: FormState }>
      cancel(input: FormKey): Promise<unknown>
    }
  }
  event: {
    subscribe(input: { types: FormEvent["type"][]; signal: AbortSignal }): AsyncIterable<FormEvent>
  }
  permission: {
    assert(input: {
      sessionID: string
      agent?: string
      source?: ToolSource
      action: string
      resources: string[]
      save: string[]
    }): Promise<void>
  }
}

function prepareTask({ task, model, edit }: AgyTask): AgyTask | undefined {
  if (typeof task !== "string" || task.length > MAX_LAUNCH_TASK || CREDENTIAL.test(task)) return
  if (model !== undefined && (typeof model !== "string" || !MODEL_SLUG.test(model) || CREDENTIAL.test(model))) return
  if (edit !== undefined && typeof edit !== "boolean") return
  // Show and delegate the same text. Keep line breaks, normalize tabs, and
  // remove other control/format characters, including bidi overrides.
  const plain = stripVTControlCharacters(task).replace(/[\p{Cc}\p{Cf}]/gu, (char) =>
    char === "\n" ? char : char === "\t" || char === "\r" ? " " : "").trim()
  if (!plain || CREDENTIAL.test(plain)) return
  return { task: plain, model, edit }
}

function launchForm(input: AgyTask): Form {
  return {
    title: `Launch Antigravity ACP (${input.edit ? "review" : "plan"} mode)?`,
    fields: [{
      key: "decision",
      type: "string",
      title: "Cancel or launch once",
      description: `${input.model ? `Model: ${input.model}\n\n` : ""}${input.task}`,
      required: true,
      options: [{ value: "deny", label: "Cancel" }, { value: "launch", label: "Launch once" }],
    }],
  }
}

async function showForm(
  ctx: PluginContext, sessionID: string, form: Form, signal: AbortSignal,
): Promise<FormAnswer | undefined> {
  if (signal.aborted) return
  const scope = new AbortController()
  const formID = `frm_${randomUUID()}`
  const key = { sessionID, formID }
  let finished = false
  let settle!: (answer: FormAnswer | undefined) => void
  const decision = new Promise<FormAnswer | undefined>((resolve) => { settle = resolve })
  const stop = () => settle(undefined)
  signal.addEventListener("abort", stop, { once: true })
  void (async () => {
    try {
      for await (const event of ctx.event.subscribe({
        types: ["form.replied", "form.cancelled"],
        signal: scope.signal,
      })) {
        if (event.data.sessionID !== sessionID || event.data.id !== formID) continue
        finished = true
        settle(event.type === "form.replied" ? event.data.answer : undefined)
        return
      }
    } finally {
      // Also fail closed if event delivery stops altogether.
      stop()
    }
  })().catch(stop)
  try {
    await ctx.session.form.create({ ...form, sessionID, id: formID, metadata: { source: AGY_PLUGIN_ID } })
    // An unusually fast reply could happen before the subscription is ready.
    // Check durable state too; never rely only on the event.
    const { state } = await ctx.session.form.get(key)
    if (state.status !== "pending") {
      finished = true
      settle(state.status === "answered" ? state.answer : undefined)
    }
    const answer = await decision
    return signal.aborted ? undefined : answer
  } catch {
    return undefined
  } finally {
    signal.removeEventListener("abort", stop)
    scope.abort()
    if (!finished) await ctx.session.form.cancel(key).catch(() => undefined)
  }
}

export const makeAgyPlugin = (run = runAgyAcp) => ({
  id: AGY_PLUGIN_ID,

  async setup(ctx: PluginContext) {
    // Claim a turn before either approval or a child process. Never retry it.
    const lastDelegation = new Map<string, string>()
    const running = new Set<string>()
    const blocked = (text: string): AgyRunOutput => ({ ok: false, text })

    async function delegate(input: AgyTask, session: Session, request: {
      sessionID: string
      signal: AbortSignal
      agent?: string
      source?: ToolSource
      progress?: ToolContext["progress"]
    }): Promise<AgyRunOutput> {
      const { sessionID, signal, agent, source, progress } = request
      if (signal.aborted) return blocked("AGY did not start: the request was cancelled.")
      if (running.has(sessionID)) return blocked("An AGY task is already active in this session.")
      running.add(sessionID)
      try {
        await ctx.permission.assert({
          sessionID,
          ...(agent === undefined ? {} : { agent }),
          ...(source === undefined ? {} : { source }),
          action: "agy",
          resources: [input.edit === true ? "edit" : "plan"],
          save: [],
        })
        const task = prepareTask(input)
        if (!task) {
          return blocked("AGY did not start: the task could not be safely shown in full. Use a concise task without credentials and, if needed, a valid model slug. Do not retry this turn.")
        }
        const launch = await showForm(ctx, sessionID, launchForm(task),
          AbortSignal.any([signal, AbortSignal.timeout(FORM_TIMEOUT)]))
        if (launch?.decision !== "launch" || signal.aborted) {
          return blocked("AGY did not start: launch was not approved. Do not retry.")
        }

        let queue = Promise.resolve()
        let forms = 0
        function present<T>(interaction: { form: Form; resolve(answer: FormAnswer | undefined): T } | undefined, requestSignal: AbortSignal) {
          if (!interaction || signal.aborted || requestSignal.aborted || forms >= 12) return Promise.resolve(undefined)
          forms++
          const result = queue.then(async () => {
            if (signal.aborted || requestSignal.aborted) return undefined
            const answer = await showForm(ctx, sessionID, interaction.form,
              AbortSignal.any([signal, requestSignal, AbortSignal.timeout(FORM_TIMEOUT)]))
            return interaction.resolve(answer)
          })
          queue = result.then(() => undefined, () => undefined)
          return result
        }
        await progress?.({ status: "Antigravity ACP is working" })
        if (signal.aborted) return blocked("AGY did not start: the request was cancelled. Do not retry.")
        const result = await run(task, {
          cwd: session.location.directory,
          signal,
          executable: ctx.options?.executable,
          onPermission: (request, requestSignal) => present(permissionForm(request), requestSignal),
          onQuestion: (request, requestSignal) => present(questionForm(request), requestSignal),
        })
        const failure = result.ok ? "" : "\nAGY failed. Do not retry automatically."
        return { ok: result.ok, text: `${result.text}${failure}` }
      } finally {
        running.delete(sessionID)
      }
    }

    await ctx.rpc.register(AgyRpc, {
      async run({ sessionID, ...task }, { signal }) {
        const session = await ctx.session.get({ sessionID }).catch(() => undefined)
        if (!session || session.location.directory !== ctx.location.directory) {
          return blocked("Open the session in its project before running /agy.")
        }
        if (session.parentID) return blocked("Run /agy from a parent session, not a child session.")
        return delegate(task, session, { sessionID, signal })
      },
    })

    await ctx.tool.transform((editor) => {
      editor.add({
        name: "agy",
        description: "Delegate one complete interactive task to official Antigravity over ACP. Only use when the user explicitly requests AGY; not a model backend. The user must confirm launch in a native form. AGY can then ask questions or request action approval in the same session. Do not retry or switch routes if it fails. Set edit=true only for requested implementation.",
        input: {
          type: "object",
          properties: {
            task: { type: "string", maxLength: MAX_LAUNCH_TASK, description: "Only the delegated task and its allowed file scope. No credentials or unrelated context." },
            model: { type: "string", description: "Optional slug from agy models (e.g. gemini-4-neon-high)." },
            edit: { type: "boolean", description: "Use AGY's review mode for implementation; false or omitted uses plan mode." },
          },
          required: ["task"],
          additionalProperties: false,
        },
        options: { codemode: false },
        async execute(input, context) {
          const { sessionID, agent, messageID, id, signal } = context
          const [session, messages] = await Promise.all([
            ctx.session.get({ sessionID }),
            ctx.session.context({ sessionID }),
          ])
          if (session.parentID) {
            return { content: "AGY delegation must be called from the parent session, not a child agent." }
          }
          const turn = messages.findLast((message) => message.type === "user")?.id
          if (!turn || running.has(sessionID) || lastDelegation.get(sessionID) === turn) {
            return { content: "AGY did not start: at most one delegation per user turn. Do not retry." }
          }
          lastDelegation.set(sessionID, turn)
          const result = await delegate(input, session, {
            sessionID, agent, signal,
            source: { type: "tool", messageID, id },
            progress: context.progress ? (state) => context.progress!(state) : undefined,
          })
          return { content: result.text }
        },
      })
    })
  },
})

export default makeAgyPlugin()
