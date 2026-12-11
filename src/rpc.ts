import type { AgyTask } from "./acp"

export const AGY_PLUGIN_ID = "opencode-agy"
export const MAX_LAUNCH_TASK = 3_000

export type AgyRunInput = AgyTask & { sessionID: string }
export type AgyRunOutput = { ok: boolean; text: string }

// A portable OpenCode plugin RPC: only JSON Schema crosses the client boundary.
export const AgyRpc = {
  id: AGY_PLUGIN_ID,
  methods: {
    run: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string", minLength: 1, maxLength: 128 },
          task: { type: "string", minLength: 1, maxLength: MAX_LAUNCH_TASK },
          model: { type: "string", maxLength: 128 },
          edit: { type: "boolean" },
        },
        required: ["sessionID", "task"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { ok: { type: "boolean" }, text: { type: "string" } },
        required: ["ok", "text"],
        additionalProperties: false,
      },
    },
  },
  events: {},
} as const
