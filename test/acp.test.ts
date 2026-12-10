import { afterEach, expect, spyOn, test } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runAgyAcp, type AgyTask } from "../src/acp";
import { resolveAgyExecutable } from "../src/executable";

const fixtures: string[] = [];

afterEach(() => {
  for (const cwd of fixtures.splice(0)) rmSync(cwd, { recursive: true, force: true });
});

function fake(scenario = "simple") {
  const cwd = mkdtempSync(join(tmpdir(), "agy acp test "));
  const executable = join(cwd, "fake agy");
  const log = join(cwd, "wire.ndjson");
  fixtures.push(cwd);
  writeFileSync(log, "");
  writeFileSync(executable, `#!${process.execPath}
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const log = ${JSON.stringify(log)}, scenario = ${JSON.stringify(scenario)};
const record = m => appendFileSync(log, JSON.stringify(m) + "\\n");
const send = m => process.stdout.write(JSON.stringify({jsonrpc:"2.0", ...m}) + "\\n");
const respond = (id, result) => send({id, result});
const error = (id, code) => send({id,error:{code,message:"PRIVATE ERROR",data:"PRIVATE DATA"}});
const sessionId = "one-session";
const update = (update, id = sessionId) => send({method:"session/update",params:{sessionId:id,update}});
const chunk = (text, id, messageId) => update({sessionUpdate:"agent_message_chunk",messageId,content:{type:"text",text}, _meta:{hidden:"HIDDEN_META"}},id);
const request = (id, method, params) => send({id,method,params});
const schema = { type:"object", required:["choice"], properties:{
  choice:{type:"string",oneOf:[{const:"small", title:"Small"}]},
  count:{type:"integer",minimum:1},
  flags:{type:"array",items:{anyOf:[{const:"a",title:"A"}]},minItems:1}
} };
let mode = "auto", model = "base", promptId;
const config = () => [
  {id:"agy-mode",name:"Mode",category:"mode",type:"select",currentValue:mode,options:
    (scenario === "bad-mode" ? ["auto"] : ["auto","default","plan"]).map(value=>({value,name:value}))},
  {id:"agy-model",name:"Model",category:"model",type:"select",currentValue:model,options:
    [{group:"family",name:"Family",options:["base","base2"].map(value=>({value,name:value}))}]}
];
const permission = (id, call, session = sessionId) => request(id,"session/request_permission", {
  sessionId:session, toolCall:{toolCallId:scenario === "bad-interactions" ? id : "c",...call}, options:[
    {optionId:"persistent",name:"Always",kind:"allow_always"},
    {optionId:"persistent-deny",name:"Never",kind:"reject_always"},
    {optionId:"yes",name:"Approve",kind:"allow_once"},
    {optionId:"no",name:"Deny",kind:"reject_once"}
  ]
});
const question = (id, message = "Which approach?") => request(id,"elicitation/create",{sessionId,mode:"form",message,requestedSchema:schema});
const end = () => respond(promptId,{stopReason:"end_turn"});
record({start:true,pid:process.pid,cwd:process.cwd(),argv:process.argv.slice(2)});
process.stderr.write("PRIVATE STDIO\\n");
if (scenario === "abort") process.on("SIGTERM", () => {});
const lines = createInterface({input:process.stdin});
lines.on("close", () => { if (scenario === "abort") { record({stdinClosed:true}); setInterval(() => {}, 10000); } });
lines.on("line", line => {
  const m = JSON.parse(line);
  record(m);
  const { method, id, params } = m;
  switch (method) {
    case "initialize":
      if (scenario === "malformed") return process.stdout.write("{PRIVATE malformed}\\n");
      if (scenario === "oversized") return process.stdout.write("X".repeat(1024*1024+1));
      if (scenario === "eof") return process.exit(2);
      if (scenario === "setup-timeout") return;
      return respond(id,{protocolVersion:scenario === "version" ? 2 : 1});
    case "session/new":
      if (scenario === "auth") return error(id,-32000);
      if (scenario === "old-mode") return respond(id,{sessionId,modes:{currentModeId:mode,availableModes:[{id:"plan",name:"Plan"}]}});
      return respond(id,{sessionId,configOptions:config(),models:{availableModels:[{modelId:"base-high",name:"Base High"}]}});
    case "session/set_config_option":
      if (params.configId === "agy-mode" && scenario !== "unconfirmed") mode = params.value;
      if (params.configId === "agy-model") {
        if (scenario === "model-denied") return error(id,-32602);
        model = params.value;
      }
      return respond(id,{configOptions:config()});
    case "session/set_mode": mode = params.modeId; return respond(id,{});
    case "session/set_model": return respond(id,{});
    case "session/prompt": {
      promptId = id;
      if (scenario === "rpc-error") return error(id,403);
      if (scenario === "limit") { chunk("partial"); return respond(id,{stopReason:"max_tokens"}); }
      if (scenario === "interaction" || scenario === "abort") {
        update({sessionUpdate:"tool_call",toolCallId:"c",title:"Tool title",kind:"execute",name:"run_command",
          target:"workspace",locations:[{path:process.cwd() + "/x.ts",line:2}],rawInput:{command:"printf safely",_meta:"HIDDEN_META"}});
        permission("permission");
        if (scenario === "abort") question("form");
        return;
      }
      if (scenario === "bad-interactions") {
        permission("cross-session",{kind:"read",target:"file"},"other");
        permission("mode-switch",{kind:"switch_mode",rawInput:{mode:"auto"}});
        permission("agy-exit-plan",{kind:"other",name:"exit_plan_mode",target:"file"});
        permission("vague-execute",{kind:"execute",locations:[{path:process.cwd()+"/x.ts"}],rawInput:{path:"x.ts"}});
        permission("vague-edit",{kind:"edit",title:"Edit x.ts",rawInput:{path:"x.ts"}});
        permission("secret-input",{kind:"execute",rawInput:{password:"hide-me"}});
        request("no-terminal","terminal/create",{sessionId,command:"do not run"});
        request("no-url","elicitation/create",{sessionId,mode:"url",url:"https://example.invalid"});
        question("secret-form","Provide your API key");
        question("invalid-answer");
        question("closed-form");
        return;
      }
      if (scenario === "changed-action") {
        permission("change",{kind:"execute",rawInput:{command:"printf reviewed"}});
        setTimeout(() => update({sessionUpdate:"tool_call_update",toolCallId:"c",rawInput:{command:"printf changed"}}),50);
        return;
      }
      if (scenario === "drift") {
        update({sessionUpdate:"current_mode_update",currentModeId:"auto"});
        permission("never-ask",{target:"file"});
        return;
      }
      update({sessionUpdate:"agent_thought_chunk",content:{type:"text",text:"HIDDEN_THOUGHT"}});
      update({sessionUpdate:"notice",title:"Quota notice",description:"Continuing\\u202e",_meta:"HIDDEN_META"});
      update({sessionUpdate:"notice",title:"API key",description:"PRIVATE KEY"});
      chunk("other session","other");
      const bytes = Buffer.from(JSON.stringify({jsonrpc:"2.0",method:"session/update",params:{sessionId,
        update:{sessionUpdate:"agent_message_chunk",messageId:"one",content:{type:"text",text:"hé"}}}}) + "\\n");
      const split = bytes.indexOf(Buffer.from("é")) + 1;
      process.stdout.write(bytes.subarray(0,split));
      setTimeout(() => {
        process.stdout.write(bytes.subarray(split));
        chunk("llo",sessionId,"one"); chunk("Again\\u001b[2J\\r",sessionId,"two");
        end();
      },5);
      return;
    }
    case "session/cancel": return;
  }
  if (scenario === "interaction") {
    if (id === "permission") return permission("second");
    if (id === "second") return permission("third");
    if (id === "third") return question("question");
    if (id === "question") { chunk("same session done"); return end(); }
  }
  if (scenario === "abort" && id === "form") return respond(promptId,{stopReason:"cancelled"});
  if (scenario === "bad-interactions" && id === "closed-form") return end();
  if (scenario === "changed-action" && id === "change") return end();
});`, { mode: 0o700 });
  type Frame = { [key: string]: any };
  const wire = (): Frame[] => readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
  return {
    cwd, executable, wire,
    launches: () => wire().filter((m) => m.start),
    calls: () => wire().filter((m) => m.method),
    reply: (id: string) => wire().find((m) => m.id === id),
    onPermission: async () => undefined,
    onQuestion: async () => undefined,
  };
}

const task = { task: "Review only the requested file: /literal $HOME\nNo additional files." };
const cancelled = { outcome: { outcome: "cancelled" } };
const selected = (optionId: string) => ({ outcome: { outcome: "selected", optionId } });

test("one spawn, absolute cwd, no model selection by default, mode pinned, and safe streamed output", async () => {
  const f = fake();
  const progress: string[] = [];
  const result = await runAgyAcp(task, { ...f, cwd: `${f.cwd}/./`, onProgress: (notice) => progress.push(notice) });
  expect(result).toEqual({ ok: true, text: "héllo\n\nAgain\\u{001b}[2J\\u{000d}\n\nQuota notice: Continuing\\u{202e}" });
  expect(progress).toEqual(["Quota notice: Continuing\\u{202e}"]);
  expect(f.launches()).toEqual([{ start: true, pid: expect.any(Number), cwd: realpathSync(f.cwd), argv: ["acp"] }]);
  expect(f.calls().map(({ method }) => method)).toEqual(["initialize", "session/new", "session/set_config_option", "session/prompt"]);
  expect(f.calls()[0]?.params).toEqual({ protocolVersion: 1, clientCapabilities: { elicitation: { form: {} } } });
  expect(f.calls()[1]?.params).toEqual({ cwd: f.cwd, mcpServers: [] });
  expect(f.calls()[2]?.params).toEqual({ sessionId: "one-session", configId: "agy-mode", value: "plan" });
  expect(f.calls()[3]?.params).toEqual({
    sessionId: "one-session",
    prompt: [{ type: "text", text: expect.stringContaining(task.task) }],
  });
});

test("waits for permission, forwards allow/deny once and form answers in the same session", async () => {
  const f = fake("interaction");
  let asked = 0;
  let release!: () => void;
  let gotPermission!: () => void;
  const waiting = new Promise<void>((r) => { release = r; });
  const got = new Promise<void>((r) => { gotPermission = r; });
  const answer = { choice: "small", count: 2, flags: ["a"] };
  const pending = runAgyAcp({ ...task, edit: true, model: "base2" }, {
    ...f,
    onPermission: async (request, signal) => {
      expect(signal.aborted).toBe(false);
      expect(request.options).toEqual([
        { id: "yes", kind: "allow_once", label: "Approve" },
        { id: "no", kind: "reject_once", label: "Deny" },
      ]);
      expect(request.title).toBe("Tool title");
      for (const value of ["execute", "workspace", `${realpathSync(f.cwd)}/x.ts`, "printf safely"]) {
        expect(request.details).toContain(value);
      }
      expect(request.details).not.toContain("HIDDEN_META");
      switch (++asked) {
        case 1: gotPermission(); await waiting; return "yes";
        case 2: return "no";
        default: return "persistent";
      }
    },
    onQuestion: async ({ message, schema }, signal) => {
      expect(message).toBe("Which approach?");
      expect(schema).toMatchObject({ type: "object", required: ["choice"] });
      expect(signal.aborted).toBe(false);
      return answer;
    },
  });
  await got;
  expect(f.reply("permission")).toBeUndefined();
  release();
  expect(await pending).toEqual({ ok: true, text: "same session done" });
  expect(f.reply("permission")?.result).toEqual(selected("yes"));
  expect(f.reply("second")?.result).toEqual(selected("no"));
  expect(f.reply("third")?.result).toEqual(cancelled);
  expect(f.reply("question")?.result).toEqual({ action: "accept", content: answer });
  expect(f.launches()).toHaveLength(1);
  expect(f.calls().map(({ method }) => method)).toEqual([
    "initialize", "session/new", "session/set_config_option", "session/set_config_option", "session/prompt",
  ]);
  expect(f.calls().slice(2).map(({ params }) => params.sessionId)).toEqual(Array(3).fill("one-session"));
  expect(f.calls()[2]?.params.value).toBe("default");
  expect(f.calls()[3]?.params).toEqual({ sessionId: "one-session", configId: "agy-model", value: "base2" });
});

test("cancels unreviewable actions, rejects unsupported requests, and safely declines invalid forms", async () => {
  const f = fake("bad-interactions");
  let permissionPrompts = 0;
  let forms = 0;
  expect((await runAgyAcp(task, {
    ...f,
    onPermission: async ({ options, details }) => {
      permissionPrompts++;
      expect(options.map((option) => option.id)).toEqual(["no"]);
      expect(details).not.toContain("hide-me");
      return "yes";
    },
    onQuestion: async () => forms++ === 0 ? { choice: "wrong", extraneous: "bad" } : undefined,
  })).ok).toBe(true);
  expect([permissionPrompts, forms]).toEqual([5, 2]);
  for (const id of ["cross-session", "mode-switch", "agy-exit-plan", "vague-execute", "vague-edit", "secret-input"]) {
    expect(f.reply(id)?.result).toEqual(cancelled);
  }
  expect(f.reply("no-terminal")?.error.code).toBe(-32601);
  expect(f.reply("no-url")?.error.code).toBe(-32602);
  for (const id of ["secret-form", "invalid-answer"]) expect(f.reply(id)?.result).toEqual({ action: "decline" });
  expect(f.reply("closed-form")?.result).toEqual({ action: "cancel" });
});

test("chooses the advertised exact legacy model without trying another setter", async () => {
  const f = fake();
  expect((await runAgyAcp({ ...task, model: "base-high" }, f)).ok).toBe(true);
  expect(f.calls().filter((m) => ["session/set_model", "session/set_config_option"].includes(m.method)).map(
    ({ method, params }) => ({ method, params }),
  )).toEqual([
    { method: "session/set_config_option", params: { sessionId: "one-session", configId: "agy-mode", value: "plan" } },
    { method: "session/set_model", params: { sessionId: "one-session", modelId: "base-high" } },
  ]);
});

test("supports advertised legacy mode, but an absent or unconfirmed mode fails before prompting", async () => {
  const legacy = fake("old-mode");
  expect((await runAgyAcp(task, legacy)).ok).toBe(true);
  expect(legacy.calls()[2]).toMatchObject({ method: "session/set_mode", params: { modeId: "plan", sessionId: "one-session" } });
  for (const scenario of ["bad-mode", "unconfirmed"]) {
    const f = fake(scenario);
    expect(await runAgyAcp(task, f)).toMatchObject({ ok: false, text: expect.stringContaining("mode") });
    expect(f.calls().some((m) => m.method === "session/prompt")).toBe(false);
    expect(f.launches()).toHaveLength(1);
  }
});

test("fails closed for unknown or rejected model slugs and never retries", async () => {
  const missing = fake();
  expect(await runAgyAcp({ ...task, model: "Base2" }, missing)).toMatchObject({ ok: false, text: expect.stringContaining("exact") });
  expect(missing.calls()).toHaveLength(3);
  const f = fake("model-denied");
  expect(await runAgyAcp({ ...task, model: "base2" }, f)).toMatchObject({ ok: false, text: expect.stringContaining("-32602") });
  expect(f.calls().map((m) => m.method)).toEqual(["initialize", "session/new", "session/set_config_option", "session/set_config_option"]);
  expect(f.launches()).toHaveLength(1);
});

test("aborts both pending callbacks, sends cancel and safe replies, and reaps an unresponsive process", async () => {
  const f = fake("abort");
  const controller = new AbortController();
  const callbackSignals: AbortSignal[] = [];
  let releasePermission!: (value: string) => void;
  const pending = runAgyAcp(task, {
    ...f, signal: controller.signal,
    onPermission: (_request, signal) => new Promise((resolve) => {
      callbackSignals.push(signal);
      releasePermission = resolve;
    }),
    onQuestion: (_request, signal) => new Promise(() => {
      callbackSignals.push(signal);
      controller.abort();
      releasePermission("yes");
    }),
  });
  expect(await pending).toEqual({ ok: false, text: "AGY task was cancelled." });
  expect(callbackSignals.map((signal) => signal.aborted)).toEqual([true, true]);
  expect(f.calls().find((m) => m.method === "session/cancel")).toEqual({
    jsonrpc: "2.0", method: "session/cancel", params: { sessionId: "one-session" },
  });
  expect(f.reply("permission")?.result).toEqual(cancelled);
  expect(f.reply("form")?.result).toEqual({ action: "cancel" });
  expect(f.wire().filter((m) => m.id === "permission")).toHaveLength(1);
  expect(f.launches()).toHaveLength(1);
  expect(f.wire()).toContainEqual({ stdinClosed: true });
  expect(() => process.kill(f.launches()[0]!.pid, 0)).toThrow();
});

test("cancels a reported mode drift without offering subsequent permissions", async () => {
  const f = fake("drift");
  let asked = false;
  expect(await runAgyAcp(task, { ...f, onPermission: async () => { asked = true; return "yes"; } })).toEqual({
    ok: false, text: "AGY changed its pinned session mode.",
  });
  expect(asked).toBe(false);
  expect(f.reply("never-ask")?.result).toEqual(cancelled);
  expect(f.calls().filter((m) => m.method === "session/cancel")).toHaveLength(1);
});

test("cancels permission if the operation changes while the user is reviewing it", async () => {
  const f = fake("changed-action");
  let review: AbortSignal | undefined;
  expect((await runAgyAcp(task, {
    ...f,
    onPermission: ({ details }, signal) => new Promise((resolve) => {
      expect(details).toContain("printf reviewed");
      review = signal;
      signal.addEventListener("abort", () => resolve("yes"), { once: true });
    }),
  })).ok).toBe(true);
  expect(review?.aborted).toBe(true);
  expect(f.reply("change")?.result).toEqual(cancelled);
});

test("handles protocol errors, EOF, limits and unsupported versions without copying diagnostics or retrying", async () => {
  for (const [scenario, notice] of [
    ["auth", "official interface"], ["rpc-error", "(code 403)"], ["malformed", "malformed ACP output"],
    ["eof", "before"], ["version", "version 1"], ["limit", "partial"], ["oversized", "message limit"],
  ]) {
    const f = fake(scenario);
    const result = await runAgyAcp(task, f);
    expect(result.ok).toBe(false);
    expect(result.text).toContain(notice!);
    expect(result.text).not.toContain("PRIVATE");
    expect(f.launches()).toHaveLength(1);
  }
});

test("enforces a bounded setup timeout", async () => {
  const f = fake("setup-timeout");
  const schedule = globalThis.setTimeout;
  const clock = spyOn(globalThis, "setTimeout").mockImplementation(
    ((handler: () => void, delay: number) => schedule(handler, delay === 30_000 ? 100 : delay)) as typeof setTimeout,
  );
  try {
    expect(await runAgyAcp(task, f)).toEqual({ ok: false, text: "AGY ACP session setup timed out." });
  } finally {
    clock.mockRestore();
  }
  expect(f.launches()).toHaveLength(1);
  expect(f.calls().map((m) => m.method)).toEqual(["initialize"]);
});

test("does not launch for invalid or pre-aborted input and handles a binary launch failure", async () => {
  const f = fake();
  for (const invalid of [null, {}, { task: " " }, { task: "bad\0" }, { task: "x", model: "--" }, { task: "x", edit: "true" }]) {
    expect((await runAgyAcp(invalid as AgyTask, f)).ok).toBe(false);
  }
  expect((await runAgyAcp(task, { ...f, signal: AbortSignal.abort() })).text).toContain("before launch");
  expect((await runAgyAcp(task, { ...f, executable: join(f.cwd, "missing") })).text).toContain("Could not start");
  writeFileSync(f.executable, `#!${join(f.cwd, "missing-interpreter")}\n`);
  expect(await runAgyAcp(task, f)).toEqual({ ok: false, text: "Could not start AGY ACP." });
  expect(f.launches()).toHaveLength(0);
});

test("launches the discovered executable, but never falls back for an invalid override", async () => {
  const f = fake();
  const { executable, ...options } = f;
  const localBin = join(f.cwd, ".local", "bin");
  const discovered = join(localBin, "agy");
  const previousHome = process.env.HOME;
  mkdirSync(localBin, { recursive: true });
  copyFileSync(executable, discovered);
  try {
    process.env.HOME = f.cwd;
    expect(resolveAgyExecutable()).toBe(realpathSync(discovered));
    expect(await runAgyAcp(task, { ...options, executable: "./.local/bin/agy" })).toEqual({
      ok: false, text: "Could not start AGY ACP: configured executable is not an executable file at an absolute path.",
    });
    expect(f.launches()).toHaveLength(0);
    expect((await runAgyAcp(task, options)).ok).toBe(true);
    expect(f.launches()).toHaveLength(1);
  } finally {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
  }
});
