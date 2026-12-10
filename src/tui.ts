const ID = "opencode-agy"

type Location = { directory: string }
type FormCreated = {
  location?: Location
  data: { form: { sessionID: string; metadata?: { source?: string } } }
}
type Context = {
  data: {
    on(type: "form.created", callback: (event: FormCreated) => void): () => void
    session: { form: {
      invalidate(sessionID: string, location?: Location): void
      sync(sessionID: string, location?: Location): Promise<void>
    } }
  }
}

export default {
  id: ID,
  setup(ctx: Context) {
    return ctx.data.on("form.created", (event) => {
      const { form } = event.data
      if (form.metadata?.source !== ID) return
      // OpenCode can load pending forms on session entry but leave the
      // visible session's form cache stale for server-plugin created forms.
      ctx.data.session.form.invalidate(form.sessionID, event.location)
      void ctx.data.session.form.sync(form.sessionID, event.location).catch(() => undefined)
    })
  },
}
