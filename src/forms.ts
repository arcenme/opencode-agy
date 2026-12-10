export type FormAnswer = Record<string, unknown>
export type Field =
  | { key: string; type: "string"; title: string; description?: string; required?: boolean; options?: Option[]; minLength?: number; maxLength?: number }
  | { key: string; type: "number" | "integer"; title: string; description?: string; required?: boolean; minimum?: number; maximum?: number }
  | { key: string; type: "boolean"; title: string; description?: string; required?: boolean }
  | { key: string; type: "multiselect"; title: string; description?: string; required?: boolean; options: Option[]; minItems?: number; maxItems?: number }
export type Form = { title: string; fields: readonly [Field, ...Field[]] }
type Option = { value: string; label: string }

type Authority = { id: string; label: string; kind: string }
type Permission = { title: string; details?: string; options: Authority[] }
type Question = { message: string; schema: unknown }

// Display untrusted wording as text. In particular, terminal controls and bidi
// overrides must not hide or visually change a command the user is approving.
function display(value: string) {
  return value.replace(/[\p{Cc}\p{Cf}]/gu, (char) =>
    char === "\n" ? "\n" : `\\u{${char.codePointAt(0)!.toString(16)}}`)
}

export function permissionForm(request: Permission) {
  const allow = request.options.find((option) => option.kind === "allow_once")
  const deny = request.options.find((option) => option.kind === "reject_once")
  // No grant when we cannot show the action, or the runtime will only accept
  // permanent approval. Cancel is also a non-grant when no reject_once exists.
  if (!allow || !request.details?.trim() || request.details.length > 3_000) return
  return {
    form: {
      title: "Antigravity: approve this action?",
      fields: [{
        key: "decision",
        type: "string",
        title: "Allow once or deny",
        description: `${display(request.title).slice(0, 160)}\n${display(request.details)}`,
        required: true,
        options: [{ value: "deny", label: "Deny" }, { value: "allow", label: "Allow once" }],
      }],
    } satisfies Form,
    resolve: (answer: FormAnswer | undefined) =>
      answer?.decision === "allow" ? allow.id : answer?.decision === "deny" ? deny?.id : undefined,
  }
}

const object = (value: unknown) =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined
const text = (value: unknown, max: number) =>
  typeof value === "string" ? display(value).slice(0, max) : undefined
const finite = (value: unknown) => typeof value === "number" && Number.isFinite(value) ? value : undefined
const natural = (value: unknown) =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined
const secret = /\b(password|passphrase|secret|api[\s_-]*key|credentials?|private[\s_-]*key|access[\s_-]*token|refresh[\s_-]*token|recovery[\s_-]*code|bearer|otp)\b/i

function options(schema: Record<string, unknown>): Option[] | undefined {
  const source = schema.enum ?? schema.oneOf ?? schema.anyOf
  if (!Array.isArray(source) || !source.length || source.length > 30) return
  const list: Option[] = []
  for (const item of source) {
    const value = typeof item === "string" ? item : object(item)?.const
    if (typeof value !== "string" || !value || value.length > 300 || secret.test(value)) return
    const label = text(object(item)?.title, 200) || display(value)
    if (secret.test(label) || list.some((option) => option.value === value)) return
    list.push({ value, label })
  }
  return list
}

function choiceValues(choices: Option[]): Option[] {
  // Keep untrusted choice strings out of form field values; map back only
  // after a valid selection. Labels are displayed, never interpreted.
  return choices.map(({ label }, index) => ({ value: String(index), label }))
}

type ValueField = { field: Field; decode(value: unknown): unknown }
function questionField(key: string, name: string, spec: Record<string, unknown>, required: boolean): ValueField | undefined {
  const title = text(spec.title, 160) || display(name)
  const description = text(spec.description, 500)
  if (spec.format === "password" || secret.test([name.replace(/([a-z])([A-Z])/g, "$1 $2"), title, description].join(" "))) return
  const base = { key, title, description, required }
  if (spec.type === "string" || spec.type === undefined) {
    if (spec.enum !== undefined || spec.oneOf !== undefined || spec.anyOf !== undefined) {
      const choices = options(spec)
      if (!choices) return
      return {
        field: { ...base, type: "string", options: choiceValues(choices) },
        decode: (value) => typeof value === "string" && /^(0|[1-9]\d*)$/.test(value) ? choices[Number(value)]?.value : undefined,
      }
    }
    // Deliberately do not evaluate externally supplied regular expressions.
    if (spec.type !== "string" || spec.pattern !== undefined || spec.format !== undefined) return
    const minLength = natural(spec.minLength) ?? 0
    const maxLength = Math.min(natural(spec.maxLength) ?? 4_000, 4_000)
    if (minLength > maxLength) return
    return {
      field: { ...base, type: "string", minLength, maxLength },
      decode: (value) => typeof value === "string" && value.length >= minLength && value.length <= maxLength ? value : undefined,
    }
  }
  if (spec.type === "boolean") return { field: { ...base, type: "boolean" }, decode: (value) => typeof value === "boolean" ? value : undefined }
  if (spec.type === "integer" || spec.type === "number") {
    if (spec.multipleOf !== undefined || spec.exclusiveMinimum !== undefined || spec.exclusiveMaximum !== undefined) return
    const minimum = finite(spec.minimum)
    const maximum = finite(spec.maximum)
    return {
      field: { ...base, type: spec.type, minimum, maximum },
      decode: (value) => {
        const number = finite(value)
        return number !== undefined && (minimum === undefined || number >= minimum) &&
          (maximum === undefined || number <= maximum) &&
          (spec.type !== "integer" || Number.isSafeInteger(number)) ? number : undefined
      },
    }
  }
  if (spec.type === "array") {
    const item = object(spec.items)
    const choices = item && options(item)
    if (!choices) return
    const minItems = natural(spec.minItems) ?? 0
    const maxItems = Math.min(natural(spec.maxItems) ?? choices.length, choices.length)
    if (minItems > maxItems) return
    return {
      field: { ...base, type: "multiselect", options: choiceValues(choices), minItems, maxItems },
      decode: (value) => {
        if (!Array.isArray(value) || value.length < minItems || value.length > maxItems || value.length !== new Set(value).size) return
        const selected = value.map((part) =>
          typeof part === "string" && /^(0|[1-9]\d*)$/.test(part) ? choices[Number(part)]?.value : undefined)
        if (selected.every((part) => part !== undefined)) return selected
      },
    }
  }
}

export function questionForm(request: Question) {
  if (secret.test(request.message) || request.message.length > 2_000) return
  const schema = object(request.schema)
  const properties = object(schema?.properties)
  if (schema?.type !== "object" || !properties) return
  const entries = Object.entries(properties)
  if (!entries.length || entries.length > 12) return
  const required = new Set(Array.isArray(schema.required) ? schema.required : [])
  if ([...required].some((name) => typeof name !== "string" || !Object.hasOwn(properties, name))) return
  const fields: Field[] = []
  const decoders: { name: string; value: ValueField }[] = []
  for (const [name, raw] of entries) {
    const spec = object(raw)
    if (!spec || name.length > 100) return
    const value = questionField(`answer_${fields.length}`, name, spec, required.has(name))
    if (!value) return
    fields.push(value.field)
    decoders.push({ name, value })
  }
  return {
    form: {
      title: `Antigravity asks: ${display(request.message)}`,
      fields: fields as [Field, ...Field[]],
    } satisfies Form,
    resolve(answer: FormAnswer | undefined): FormAnswer | undefined {
      if (!answer) return
      const result: [string, unknown][] = []
      for (const { name, value } of decoders) {
        if (!Object.hasOwn(answer, value.field.key) && !required.has(name)) continue
        const decoded = value.decode(answer[value.field.key])
        if (decoded === undefined) return
        result.push([name, decoded])
      }
      return Object.fromEntries(result)
    },
  }
}
