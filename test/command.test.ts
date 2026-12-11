import { expect, test } from "bun:test"
import { parseAgyCommand } from "../src/command"

const usage = "Usage: /agy [--model SLUG] [--edit] [--] TASK"

test("uses plan mode and the AGY default model unless options are explicit", () => {
  expect(parseAgyCommand("/agy Review src/")).toEqual({ task: "Review src/" })
  expect(parseAgyCommand("/agy --edit Update README.md")).toEqual({
    task: "Update README.md", edit: true,
  })
  expect(parseAgyCommand("/agy --model Model.v2_fast Review src/")).toEqual({
    task: "Review src/", model: "Model.v2_fast",
  })
})

test("accepts leading options in either order", () => {
  const expected = { task: "Update README.md", edit: true, model: "model-v2" }
  expect(parseAgyCommand("/agy --model model-v2 --edit Update README.md")).toEqual(expected)
  expect(parseAgyCommand(" \t/agy\t--edit --model\tmodel-v2\nUpdate README.md")).toEqual(expected)
})

test("preserves literal task text after the first non-option, including line breaks", () => {
  const task = "Explain  \"$(whoami)\" and 'a|b'; keep --edit, --model, and --.\r\n\tIndents  stay.  \n"
  expect(parseAgyCommand(`/agy ${task}`)).toEqual({ task })
})

test("-- allows a task to start with an option", () => {
  expect(parseAgyCommand("/agy --edit -- --model note\n  next line")).toEqual({
    task: "--model note\n  next line", edit: true,
  })
  expect(parseAgyCommand("/agy -- --help")).toEqual({ task: "--help" })
})

test("help alone and missing tasks expose usage", () => {
  expect(() => parseAgyCommand("/agy --help \n")).toThrow(usage)
  for (const input of ["/agy", "/agy \n\t", "/agy --edit", "/agy --model test", "/agy --"]) {
    expect(() => parseAgyCommand(input)).toThrow(`Provide a task for AGY.\n${usage}`)
  }
})

test("rejects inputs that are not the /agy command", () => {
  for (const input of ["", "Review src/", "/agy-other Review src/"]) {
    expect(() => parseAgyCommand(input)).toThrow(`Expected the /agy command.\n${usage}`)
  }
})

test("rejects unknown flags before the task", () => {
  for (const option of ["--force", "-x", "--model=exact-slug", "--help"]) {
    expect(() => parseAgyCommand(`/agy ${option} Review src/`)).toThrow(
      `Unknown AGY option. Use -- before a task that starts with an option.\n${usage}`,
    )
  }
})

test("rejects duplicate model or edit options", () => {
  expect(() => parseAgyCommand("/agy --edit --edit Fix README.md")).toThrow(
    `Specify --edit only once.\n${usage}`,
  )
  expect(() => parseAgyCommand("/agy --model a --edit --model b Fix README.md")).toThrow(
    `Specify --model only once.\n${usage}`,
  )
})

test("requires an exact model slug with the transport's length limit", () => {
  const model = "m".repeat(128)
  expect(parseAgyCommand(`/agy --model ${model} Review src/`)).toEqual({ task: "Review src/", model })
  for (const slug of ["--edit", "-bad", ".bad", "bad/model", '"model"', "bad😀", `${model}m`]) {
    expect(() => parseAgyCommand(`/agy --model ${slug} Review src/`)).toThrow(
      `Provide an exact AGY model slug after --model.\n${usage}`,
    )
  }
  expect(() => parseAgyCommand("/agy --model")).toThrow(`Provide an exact AGY model slug after --model.\n${usage}`)
})
