import type { AgyTask } from "./acp"

const USAGE = "Usage: /agy [--model SLUG] [--edit] [--] TASK"
// Match the ACP transport's model check without changing the supplied slug.
const MODEL_SLUG = /^[a-z0-9][a-z0-9._-]{0,127}$/iu

function usageError(reason?: string): Error {
  return new Error(reason ? `${reason}\n${USAGE}` : USAGE)
}

export function parseAgyCommand(text: string): AgyTask {
  const command = /^\s*\/agy(?=\s|$)/u.exec(text)
  if (!command) throw usageError("Expected the /agy command.")

  let rest = text.slice(command[0].length).trimStart()
  if (/^--help\s*$/u.test(rest)) throw usageError()

  let model: string | undefined
  let edit = false
  while (true) {
    const option = /^-\S+/u.exec(rest)?.[0]
    if (!option) break
    rest = rest.slice(option.length).trimStart()
    if (option === "--") break
    if (option === "--edit") {
      if (edit) throw usageError("Specify --edit only once.")
      edit = true
      continue
    }
    if (option === "--model") {
      if (model !== undefined) throw usageError("Specify --model only once.")
      const slug = /^\S+/u.exec(rest)?.[0]
      if (!slug || !MODEL_SLUG.test(slug)) {
        throw usageError("Provide an exact AGY model slug after --model.")
      }
      model = slug
      rest = rest.slice(slug.length).trimStart()
      continue
    }
    throw usageError("Unknown AGY option. Use -- before a task that starts with an option.")
  }

  if (!rest) throw usageError("Provide a task for AGY.")
  // Once the task starts, everything after it is text, not command syntax.
  return { task: rest, ...(model !== undefined ? { model } : {}), ...(edit ? { edit } : {}) }
}
