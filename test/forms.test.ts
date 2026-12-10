import { expect, test } from "bun:test"
import { permissionForm, questionForm } from "../src/forms"

test("permission is per action, without a hidden default, and reveals terminal controls", () => {
  const options = [
    { id: "0", kind: "allow_always", label: "Always" },
    { id: "1", kind: "allow_once", label: "Allow" },
    { id: "2", kind: "reject_once", label: "Deny" },
  ]
  const request = { title: "Run command", details: "cat file\u202E.ts", options }
  const prompt = permissionForm(request)!
  expect(prompt.form.fields[0].description).toContain("\\u{202e}")
  expect(prompt.form.fields[0]).not.toHaveProperty("default")
  expect(prompt.resolve(undefined)).toBeUndefined()
  expect(prompt.resolve({ decision: "always" })).toBeUndefined()
  expect(prompt.resolve({ decision: "deny" })).toBe("2")
  expect(prompt.resolve({ decision: "allow" })).toBe("1")
  expect(permissionForm({ ...request, details: undefined })).toBeUndefined()
  expect(permissionForm({ ...request, options: options.filter(({ kind }) => kind !== "allow_once") })).toBeUndefined()
})

test("non-secret clarification validates typed answers and carries original keys and values", () => {
  const prompt = questionForm({
    message: "Pick a layout and a column count.",
    schema: {
      type: "object",
      properties: {
        layout: { oneOf: [{ const: "grid", title: "Grid" }, { const: "list", title: "List" }] },
        cols: { type: "integer", minimum: 1, maximum: 5 },
        responsive: { type: "boolean" },
      },
      required: ["layout", "cols"],
    },
  })!
  expect(prompt.resolve({ answer_0: "1", answer_1: 2, answer_2: false })).toEqual({
    layout: "list", cols: 2, responsive: false,
  })
  expect(prompt.resolve({ answer_0: "list", answer_1: 2 })).toBeUndefined()
  expect(prompt.resolve({ answer_0: "1", answer_1: 6 })).toBeUndefined()
  expect(prompt.resolve({ answer_0: "1" })).toBeUndefined()
  expect(prompt.resolve(undefined)).toBeUndefined()
})

test("secret and unsupported schemas are not rendered as forms", () => {
  for (const properties of [
    { apiKey: { type: "string" } },
    { clientSecret: { type: "string" } },
    { secret: { type: "string", format: "password" } },
    { anything: { type: "object", properties: {} } },
    { regex: { type: "string", pattern: "expensive*regexp" } },
  ]) {
    expect(questionForm({ message: "Please answer", schema: { type: "object", properties } })).toBeUndefined()
  }
})
