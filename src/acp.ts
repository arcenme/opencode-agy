import { spawn } from "node:child_process";
import { isAbsolute, resolve } from "node:path";
import { resolveAgyExecutable } from "./executable";

export type AgyTask = { task: string; model?: string; edit?: boolean };

type Dict = Record<string, unknown>;
type Id = string | number;
type PermissionOption = { id: string; label: string; kind: string };
type AcpOptions = {
  cwd: string;
  signal?: AbortSignal;
  executable?: string;
  onPermission: (
    request: { title: string; details?: string; options: PermissionOption[] },
    signal: AbortSignal,
  ) => Promise<string | undefined>;
  onQuestion: (
    request: { message: string; schema: unknown },
    signal: AbortSignal,
  ) => Promise<Dict | undefined>;
  onProgress?: (text: string) => void;
};
type Outcome = { ok: boolean; text: string };

const MAX_FRAME = 1024 * 1024;
const MAX_TASK = 64 * 1024;
const MAX_DETAIL = 16 * 1024;
const SETUP_TIMEOUT = 30_000;
const TURN_TIMEOUT = 8 * 60_000;
const CLEANUP_STEP = 250;
const PERMISSION_CANCEL = { outcome: { outcome: "cancelled" } };
const FORM_CANCEL = { action: "cancel" };
const FORM_DECLINE = { action: "decline" };
const SECRET_FIELD = /(?:password|passwd|passphrase|secret|credential|api[\s_-]*key|(?:access|refresh|auth)[\s_-]*token|private[\s_-]*key|recovery[\s_-]*code|credit[\s_-]*card|(?:^|[\s_-])(?:token|authorization)(?:$|[\s_-]))/iu;
const SECRET_VALUE = /(?:\bBearer\s+[\w./+=-]+|-----BEGIN[^-\n]*PRIVATE KEY-----|https?:\/\/[^/\s@]+@|(?:token|password|passwd|secret|api[_-]?key)[\w"']*\s*[:=]\s*\S+)/iu;

const record = (value: unknown): Dict | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Dict : undefined;
const array = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
const text = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() ? value : undefined;
const isId = (value: unknown): value is Id =>
  typeof value === "string" || (typeof value === "number" && Number.isSafeInteger(value));
const visible = (value: string): string =>
  value.replace(/[\p{Cc}\p{Cf}]/gu, (char) => char === "\n" ? char :
    `\\u{${char.codePointAt(0)!.toString(16).padStart(4, "0")}}`);
const identifier = (value: string | undefined) => value?.toLowerCase().replace(/[^a-z0-9]/gu, "");

class Problem extends Error {}

function select(options: unknown, category: string, id?: string) {
  return array(options).map(record).find((item) => item?.type === "select" && text(item.id) &&
    (id === undefined ? item.category === category || item.id === category : item.id === id));
}

function offers(option: Dict | undefined, value: string): boolean {
  return array(option?.options).some((entry) => {
    const item = record(entry);
    return item?.value === value ||
      array(item?.options).some((choice) => record(choice)?.value === value);
  });
}

// Only permission UI sees these summaries, never the transcript or diagnostics.
// An incomplete or credential-like summary is not eligible for approval.
type ToolSummary = {
  title?: string;
  kind?: string;
  name?: string;
  parts: Record<string, string>;
  hidden: boolean;
  command: boolean;
  mutation: boolean;
  inputTarget: boolean;
  modeSwitch: boolean;
};

function summarize(tool: Dict, previous?: ToolSummary): ToolSummary {
  let hidden = previous?.hidden ?? false;
  const parts = { ...previous?.parts };
  const describe = (label: string, value: unknown) => {
    if (value == null) return;
    let sensitive = false;
    const shown = JSON.stringify(value, (key, entry) => {
      if (key === "_meta") return undefined;
      if (SECRET_FIELD.test(key) || (typeof entry === "string" && SECRET_VALUE.test(entry))) {
        sensitive = true;
        return "[hidden]";
      }
      return entry;
    });
    if (sensitive || !shown || shown.length > MAX_DETAIL) {
      hidden = true;
      parts[label] = "[withheld: sensitive or too long to review]";
    } else {
      parts[label] = shown;
    }
  };
  const kind = text(tool.kind) ?? previous?.kind;
  const name = text(tool.name) ?? previous?.name;
  describe("Kind", kind);
  describe("Tool", name);
  describe("Target", text(tool.target));
  const locations = array(tool.locations).flatMap((item) => {
    const location = record(item);
    const path = text(location?.path);
    return path && isAbsolute(path) ? [{ path, line: Number.isSafeInteger(location?.line) ? location?.line : undefined }] : [];
  });
  if (Array.isArray(tool.locations)) delete parts.Locations;
  if (locations.length) describe("Locations", locations);
  const input = record(tool.rawInput);
  const hasInput = (input && Object.keys(input).some((key) => key !== "_meta")) ||
    (Array.isArray(tool.rawInput) && tool.rawInput.length) || text(tool.rawInput);
  let command = previous?.command ?? false;
  let mutation = previous?.mutation ?? false;
  let inputTarget = previous?.inputTarget ?? false;
  let modeSwitch = previous?.modeSwitch ?? false;
  if (tool.rawInput != null) {
    // An explicit replacement supersedes cached raw input, even if now empty.
    delete parts.Input;
    if (hasInput) describe("Input", tool.rawInput);
    const fields = new Map(Object.entries(input ?? {}).map(([key, value]) => [identifier(key), value]));
    command = ["command", "cmd", "commandline", "shellcommand", "script", "argv"].some((key) => {
      const value = fields.get(key);
      return !!text(value) || (Array.isArray(value) && !!text(value[0]) && value.every((arg) => typeof arg === "string"));
    });
    mutation = [
      "content", "newtext", "newstring", "replacement", "replacementcontent", "targetcontent", "patch", "diff",
      "destination", "destinationpath", "newpath", "edits", "changes", "operations", "replacementchunks",
    ].some((key) => {
      const value = fields.get(key);
      return typeof value === "string" || (Array.isArray(value) && value.length > 0);
    });
    inputTarget = ["path", "filepath", "absolutepath", "targetfile", "filename", "file", "source", "sourcepath", "target"]
      .some((key) => !!text(fields.get(key)));
    modeSwitch ||= [fields.get("mode"), fields.get("modeid"), fields.get("permissionmode")].some((value) =>
      typeof value === "string" && ["plan", "default", "accept-edits", "auto"].includes(value));
  }
  const title = text(tool.title);
  modeSwitch ||= [kind, name, title, text(tool.target)].some((value) => {
    const id = identifier(value);
    return id === "switchmode" || !!id && /(?:enterplanmode|exitplanmode|switchpermissionmode|setpermissionmode|approveplan)/u.test(id);
  });
  return {
    title: title && title.length <= 1024 && !SECRET_VALUE.test(title) ? visible(title) : previous?.title,
    kind, name, parts, hidden, command, mutation, inputTarget, modeSwitch,
  };
}

function permissionOptions(value: unknown): PermissionOption[] {
  const seen = new Set<string>();
  const choices: PermissionOption[] = [];
  for (const entry of array(value)) {
    const option = record(entry);
    const id = text(option?.optionId);
    const label = text(option?.name);
    if (!id || seen.has(id) || !label) return [];
    seen.add(id);
    if ((option?.kind === "allow_once" || option?.kind === "reject_once") &&
      label.length <= 256 && !SECRET_VALUE.test(label)) {
      choices.push({ id, label: visible(label), kind: option.kind });
    }
  }
  return choices;
}

// Form mode is deliberately limited to ACP's flat, non-sensitive schema subset.
type Check = (value: unknown) => boolean;
const allowedKeys = (obj: Dict, keys: string) => Object.keys(obj).every((key) => keys.split(" ").includes(key));
const natural = (value: unknown) => value === undefined ||
  (typeof value === "number" && Number.isSafeInteger(value) && value >= 0);
const number = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const lower = (value: number, bound: unknown) => !number(bound) || value >= bound;
const upper = (value: number, bound: unknown) => !number(bound) || value <= bound;

function enumValues(field: Dict, alternative: "oneOf" | "anyOf"): string[] | undefined {
  if (field.enum !== undefined && field[alternative] !== undefined) return;
  const values = field.enum ?? array(field[alternative]).map((entry) => {
    const item = record(entry);
    return item && allowedKeys(item, "const title") ? item.const : undefined;
  });
  if (Array.isArray(values) && values.length && values.every((value) => typeof value === "string")) return values;
}

function formatMatches(value: string, format: unknown): boolean {
  if (format === undefined) return true;
  if (format === "email") return /^[^\s@]+@[^\s@]+$/u.test(value);
  if (format === "uri") {
    try { return /^[a-z][a-z0-9+.-]*:/iu.test(value) && !!new URL(value); } catch { return false; }
  }
  if (format === "date") {
    return /^\d{4}-\d\d-\d\d$/u.test(value) && Number.isFinite(Date.parse(value)) &&
      new Date(value).toISOString().slice(0, 10) === value;
  }
  return format === "date-time" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/iu.test(value) &&
    formatMatches(value.slice(0, 10), "date") && Number.isFinite(Date.parse(value));
}

function fieldCheck(field: Dict): Check | undefined {
  const common = "type title description default";
  if (field.type === "boolean" && allowedKeys(field, common)) return (value) => typeof value === "boolean";
  if ((field.type === "number" || field.type === "integer") && allowedKeys(field, `${common} minimum maximum`) &&
    [field.minimum, field.maximum].every((v) => v === undefined || number(v))) {
    return (value) => number(value) && (field.type !== "integer" || Number.isInteger(value)) &&
      lower(value, field.minimum) && upper(value, field.maximum);
  }
  if (field.type === "string" && allowedKeys(field, `${common} minLength maxLength format enum oneOf`) &&
    natural(field.minLength) && natural(field.maxLength) &&
    [undefined, "email", "uri", "date", "date-time"].includes(field.format as string | undefined)) {
    const values = enumValues(field, "oneOf");
    if (!values && (field.enum !== undefined || field.oneOf !== undefined)) return;
    return (value) => typeof value === "string" && (!values || values.includes(value)) &&
      lower([...value].length, field.minLength) && upper([...value].length, field.maxLength) &&
      formatMatches(value, field.format);
  }
  if (field.type === "array" && allowedKeys(field, `${common} items minItems maxItems uniqueItems`) &&
    natural(field.minItems) && natural(field.maxItems) &&
    [undefined, true, false].includes(field.uniqueItems as boolean | undefined)) {
    const item = record(field.items);
    const values = item && allowedKeys(item, "type enum anyOf") ? enumValues(item, "anyOf") : undefined;
    if (!values || (item?.type !== undefined && item.type !== "string")) return;
    return (value) => Array.isArray(value) && lower(value.length, field.minItems) &&
      upper(value.length, field.maxItems) && value.every((v: unknown) => typeof v === "string" && values.includes(v)) &&
      (field.uniqueItems === false || new Set(value).size === value.length);
  }
}

function formCheck(schema: Dict): Check | undefined {
  const props = record(schema.properties);
  if (schema.type !== "object" || !props ||
    !allowedKeys(schema, "$schema type title description properties required additionalProperties") ||
    (schema.additionalProperties !== undefined && typeof schema.additionalProperties !== "boolean") ||
    [schema.title, schema.description].some((v) => typeof v === "string" && SECRET_FIELD.test(v))) return;
  if (schema.required !== undefined && !Array.isArray(schema.required)) return;
  const required = array(schema.required);
  if (!required.every((v) => typeof v === "string" && Object.hasOwn(props, v))) return;
  const checks = new Map<string, Check>();
  for (const [key, value] of Object.entries(props)) {
    const field = record(value);
    if (!field || ["__proto__", "prototype", "constructor"].includes(key) ||
      [key, field.title, field.description].some((v) => typeof v === "string" && SECRET_FIELD.test(v)) ||
      SECRET_VALUE.test(JSON.stringify(field))) return;
    const check = fieldCheck(field);
    if (!check) return;
    checks.set(key, check);
  }
  return (value) => {
    const content = record(value);
    return !!content && required.every((key) => Object.hasOwn(content, key as string)) &&
      Object.entries(content).every(([key, entry]) => checks.get(key)?.(entry) &&
        !(typeof entry === "string" && SECRET_VALUE.test(entry)) &&
        !(Array.isArray(entry) && entry.some((v) => typeof v === "string" && SECRET_VALUE.test(v))));
  };
}

export function runAgyAcp(input: AgyTask, options: AcpOptions): Promise<Outcome> {
  const fail = (text: string): Promise<Outcome> => Promise.resolve({ ok: false, text });
  if (!input || typeof input !== "object" || Array.isArray(input) || !text(input.task) ||
    input.task.includes("\0") || Buffer.byteLength(input.task) > MAX_TASK) return fail("Provide a non-empty, valid AGY task.");
  const { task, model, edit } = input;
  if (model !== undefined && (typeof model !== "string" || !/^[a-z0-9][a-z0-9._-]{0,127}$/iu.test(model))) {
    return fail("Provide an exact AGY model slug.");
  }
  if (edit !== undefined && typeof edit !== "boolean") return fail("The AGY edit option must be a boolean.");
  if (typeof options?.cwd !== "string" || !options.cwd.trim() || options.cwd.includes("\0")) {
    return fail("Provide a valid AGY working directory.");
  }
  if (typeof options.onPermission !== "function" || typeof options.onQuestion !== "function") {
    return fail("AGY ACP requires permission and form handlers.");
  }
  const { signal } = options;
  if (signal?.aborted) return fail("AGY task was cancelled before launch.");
  const cwd = resolve(options.cwd);
  const mode = edit ? "default" : "plan";
  const executable = resolveAgyExecutable(options.executable);
  if (!executable) {
    return fail(options.executable === undefined
      ? "Could not start AGY ACP: executable not found."
      : "Could not start AGY ACP: configured executable is not an executable file at an absolute path.");
  }

  let child: ReturnType<typeof launch>;
  try {
    child = launch(executable, cwd);
  } catch {
    return fail("Could not start AGY ACP.");
  }

  return new Promise((done) => {
    let sessionId: string | undefined;
    let modeConfigId: string | undefined;
    let modelConfigId: string | undefined;
    let modePinned = false;
    let turn = false;
    let closed = false;
    let result: Outcome | undefined;
    let number = 0;
    let frame: Buffer<ArrayBufferLike> = Buffer.alloc(0);
    const utf8 = new TextDecoder("utf-8", { fatal: true });
    const outbound = new Map<number, { method: string; resolve: (value: unknown) => void; reject: (error: Problem) => void }>();
    const interactions = new Map<Id, (value: Dict) => void>();
    const permissionTools = new Map<Id, string>();
    const tools = new Map<string, ToolSummary>();
    const chunks: string[] = [];
    const notices: string[] = [];
    let outputSize = 0;
    let messageId: string | undefined;
    let cleanup: ReturnType<typeof setTimeout> | undefined;
    let timeout = setTimeout(() => finish("AGY ACP session setup timed out."), SETUP_TIMEOUT);

    function complete() {
      if (cleanup !== undefined) clearTimeout(cleanup);
      done(result!);
    }

    function send(message: Dict) {
      if (closed || !child.stdin.writable) return;
      const wire = JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n";
      if (Buffer.byteLength(wire) + (child.stdin.writableLength ?? 0) > MAX_FRAME) {
        finish("AGY ACP exceeded the transport buffer limit.");
        return;
      }
      try { child.stdin.write(wire); } catch { finish("Could not write to AGY ACP."); }
    }

    function finish(problem?: string, cancel = true) {
      if (result) return;
      const message = chunks.join("").trim();
      result = {
        ok: !problem,
        text: [problem, message, ...notices].filter(Boolean).join("\n\n") || "AGY completed without a text response.",
      };
      clearTimeout(timeout);
      signal?.removeEventListener("abort", abort);
      const cancelTurn = !!problem && cancel && turn && !!sessionId && !closed && child.stdin.writable;
      if (cancelTurn) send({ method: "session/cancel", params: { sessionId } });
      for (const settle of interactions.values()) settle(FORM_CANCEL);
      for (const rpc of outbound.values()) rpc.reject(new Problem("AGY ACP ended."));
      outbound.clear();
      if (closed) return complete();
      const endStdin = () => {
        try { child.stdin.end(); } catch { /* Continue to the bounded signal-based cleanup. */ }
        cleanup = setTimeout(() => {
          try { child.kill("SIGTERM"); } catch { /* The process may already be gone. */ }
          cleanup = setTimeout(() => {
            try { child.kill("SIGKILL"); } catch { /* The process may already be gone. */ }
            cleanup = setTimeout(() => {
              child.stdin.destroy();
              child.stdout.destroy();
              child.unref();
              complete();
            }, CLEANUP_STEP);
          }, CLEANUP_STEP);
        }, CLEANUP_STEP);
      };
      if (cancelTurn) cleanup = setTimeout(endStdin, CLEANUP_STEP);
      else endStdin();
    }

    const abort = () => finish("AGY task was cancelled.");

    function call(method: string, params: Dict): Promise<unknown> {
      if (result) return Promise.reject(new Problem("AGY ACP ended."));
      const id = ++number;
      return new Promise((resolve, reject) => {
        outbound.set(id, { method, resolve, reject });
        send({ id, method, params });
      });
    }

    function update(params: Dict | undefined) {
      if (!sessionId || params?.sessionId !== sessionId) return;
      const data = record(params.update);
      switch (data?.sessionUpdate) {
        case "current_mode_update":
          if (modePinned && data.currentModeId !== mode) finish("AGY changed its pinned session mode.");
          break;
        case "config_option_update":
          if (modePinned && modeConfigId && select(data.configOptions, "mode", modeConfigId)?.currentValue !== mode) {
            finish("AGY changed its pinned session mode.");
          } else if (modelConfigId && select(data.configOptions, "model", modelConfigId)?.currentValue !== model) {
            finish("AGY changed the requested model.");
          }
          break;
        case "tool_call":
        case "tool_call_update": {
          const id = text(data.toolCallId);
          if (!turn || !id) break;
          const prior = tools.get(id);
          const next = summarize(data, prior);
          if (prior && JSON.stringify(prior) !== JSON.stringify(next)) {
            for (const [requestId, toolId] of permissionTools) {
              if (toolId === id) interactions.get(requestId)?.(PERMISSION_CANCEL);
            }
          }
          cacheTool(id, next);
          break;
        }
        case "agent_message_chunk": {
          const content = record(data.content);
          if (!turn || content?.type !== "text" || typeof content.text !== "string") break;
          const nextId = text(data.messageId);
          const separator = nextId && messageId && nextId !== messageId ? "\n\n" : "";
          messageId = nextId;
          const chunk = visible(content.text);
          outputSize += Buffer.byteLength(chunk) + separator.length;
          if (outputSize > MAX_FRAME) return finish("AGY exceeded the response limit.");
          if (chunk) chunks.push(separator + chunk);
          break;
        }
        case "notice": {
          const title = text(data.title);
          if (!title || title.length > 512 || SECRET_VALUE.test(title) || SECRET_FIELD.test(title)) break;
          const description = text(data.description);
          const notice = visible(description && description.length <= 1024 && !SECRET_VALUE.test(description) &&
            !SECRET_FIELD.test(description) ? `${title}: ${description}` : title);
          if (notices.length < 16 && !notices.includes(notice)) {
            notices.push(notice);
            try { options.onProgress?.(notice); } catch { /* Display failure is not authorization. */ }
          }
          break;
        }
      }
    }

    function cacheTool(id: string, summary: ToolSummary) {
      if (!tools.has(id) && tools.size >= 128) {
        const pending = new Set(permissionTools.values());
        const oldest = [...tools.keys()].find((key) => !pending.has(key));
        if (oldest !== undefined) tools.delete(oldest);
      }
      tools.set(id, summary);
    }

    function interact(id: Id, cancelled: Dict, handler: (signal: AbortSignal) => Promise<Dict>) {
      const controller = new AbortController();
      const settle = (answer: Dict) => {
        if (interactions.get(id) !== settle) return;
        interactions.delete(id);
        permissionTools.delete(id);
        send({ id, result: result ? cancelled : answer });
        controller.abort();
      };
      interactions.set(id, settle);
      void Promise.resolve().then(() => controller.signal.aborted ? cancelled : handler(controller.signal))
        .then(settle, () => settle(cancelled));
    }

    function request(id: Id, method: string, params: Dict | undefined) {
      const reject = (code: number, message: string) => send({ id, error: { code, message } });
      if (interactions.has(id)) return finish("AGY sent a duplicate pending ACP request.");
      if (method !== "session/request_permission" && method !== "elicitation/create") return reject(-32601, "Method not found");
      const permission = method === "session/request_permission";
      const cancelled = permission ? PERMISSION_CANCEL : FORM_CANCEL;
      if (!permission && params?.mode !== "form") {
        return reject(-32602, "Unsupported elicitation mode");
      }
      if (result || !turn || params?.sessionId !== sessionId || interactions.size >= 16) {
        return send({ id, result: cancelled });
      }
      if (permission) {
        const call = record(params?.toolCall);
        const callId = text(call?.toolCallId);
        if (!call || !callId) return send({ id, result: cancelled });
        for (const [requestId, toolId] of permissionTools) {
          if (toolId !== callId) continue;
          interactions.get(requestId)?.(PERMISSION_CANCEL);
          return send({ id, result: cancelled });
        }
        const summary = summarize(call, tools.get(callId));
        const { title, kind, name, parts, hidden, command, mutation, inputTarget, modeSwitch } = summary;
        const detail = visible(Object.entries(parts).map(([label, value]) => `${label}: ${value}`).join("\n"));
        const details = detail.length > MAX_DETAIL ? "[withheld: too long to review]" : detail || undefined;
        const operation = identifier(name) ?? "";
        const executable = kind === "execute" || /(?:runcommand|exec|terminal|shell|bash|powershell)/u.test(operation);
        const mutating = ["edit", "delete", "move"].includes(kind ?? "") ||
          /(?:edit|write|replace|patch|delete|move|remove|rename|create)/u.test(operation);
        const readOnly = ["read", "search", "fetch", "think"].includes(kind ?? "");
        const reviewable = !hidden && detail.length <= MAX_DETAIL && !modeSwitch &&
          !!(parts.Target || parts.Locations || parts.Input) &&
          (executable ? command : mutating ? mutation && (inputTarget || !!parts.Target || !!parts.Locations) : readOnly);
        const choices = permissionOptions(params?.options).filter((choice) => reviewable || choice.kind === "reject_once");
        if (!choices.length) return send({ id, result: cancelled });
        const ids = new Set(choices.map((choice) => choice.id));
        cacheTool(callId, summary);
        permissionTools.set(id, callId);
        interact(id, cancelled, async (signal) => {
          const choice = await options.onPermission({ title: title ?? "AGY tool permission", details, options: choices }, signal);
          return choice !== undefined && ids.has(choice)
            ? { outcome: { outcome: "selected", optionId: choice } }
            : cancelled;
        });
        return;
      }
      const message = text(params?.message);
      const schema = record(params?.requestedSchema);
      const check = schema && formCheck(schema);
      if (!message || message.length > 8192 || SECRET_FIELD.test(message) || SECRET_VALUE.test(message) || !check) {
        return send({ id, result: FORM_DECLINE });
      }
      interact(id, cancelled, async (signal) => {
        const answer = await options.onQuestion({ message: visible(message), schema: structuredClone(schema) }, signal);
        if (answer === undefined) return FORM_CANCEL;
        // Validate the wire representation, not values that JSON would rewrite.
        const wire = JSON.stringify(answer);
        if (!wire || Buffer.byteLength(wire) > MAX_TASK) return FORM_DECLINE;
        const content = JSON.parse(wire) as unknown;
        if (check(content)) return { action: "accept", content };
        return FORM_DECLINE;
      });
    }

    function receive(line: Buffer) {
      const msg = record(JSON.parse(utf8.decode(line)));
      if (!msg || msg.jsonrpc !== "2.0") throw new Problem("AGY sent an invalid ACP message.");
      if (Object.hasOwn(msg, "method")) {
        if (!text(msg.method) || typeof msg.method !== "string" || Object.hasOwn(msg, "result") || Object.hasOwn(msg, "error")) {
          throw new Problem("AGY sent an invalid ACP method.");
        }
        if (Object.hasOwn(msg, "id")) {
          if (!isId(msg.id)) throw new Problem("AGY sent an invalid ACP request ID.");
          request(msg.id, msg.method, record(msg.params));
        } else if (!result && msg.method === "session/update") update(record(msg.params));
        return;
      }
      if (result) return;
      const hasResult = Object.hasOwn(msg, "result");
      const hasError = Object.hasOwn(msg, "error");
      const rpc = typeof msg.id === "number" ? outbound.get(msg.id) : undefined;
      if (!rpc || hasError === hasResult) throw new Problem("AGY sent an unexpected ACP response.");
      const error = record(msg.error);
      if (hasError && (!error || !Number.isInteger(error.code) || typeof error.message !== "string")) {
        throw new Problem("AGY sent an invalid ACP error.");
      }
      outbound.delete(msg.id as number);
      if (rpc.method === "session/prompt") {
        turn = false;
        if (interactions.size) {
          rpc.reject(new Problem("AGY ended the turn with pending interactions."));
          return finish("AGY ended the turn with pending interactions.", false);
        }
      }
      if (hasError) {
        rpc.reject(new Problem(error?.code === -32000
          ? "AGY requires sign-in in its official interface."
          : `AGY ACP ${rpc.method} failed (code ${error?.code}).`));
      } else {
        const config = record(msg.result)?.configOptions;
        if (rpc.method === "session/set_config_option" && !modePinned &&
          select(config, "mode", modeConfigId)?.currentValue === mode) modePinned = true;
        else if (rpc.method === "session/set_mode" && record(msg.result)) modePinned = true;
        rpc.resolve(msg.result);
      }
    }

    child.stdout.on("data", (data: Buffer) => {
      try {
        let start = 0;
        while (start < data.length) {
          const end = data.indexOf(10, start);
          const piece = data.subarray(start, end === -1 ? data.length : end);
          if (frame.length + piece.length > MAX_FRAME) throw new Problem("AGY exceeded the ACP message limit.");
          frame = frame.length ? Buffer.concat([frame, piece]) : piece;
          if (end === -1) break;
          receive(frame);
          frame = Buffer.alloc(0);
          start = end + 1;
        }
      } catch (error) {
        finish(error instanceof Problem ? error.message : "AGY sent malformed ACP output.");
      }
    });
    child.stdout.on("end", () => {
      if (outbound.size || frame.length) finish("AGY ACP output ended before a complete response.", false);
    });
    child.stdout.on("error", () => finish("Could not read AGY ACP output."));
    child.stdin.on("error", () => finish("Could not write to AGY ACP."));
    child.once("error", () => finish("Could not start AGY ACP."));
    child.once("close", () => {
      closed = true;
      if (result) complete();
      else finish("AGY ACP exited before completing the task.", false);
    });
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();

    void (async () => {
      const init = record(await call("initialize", {
        protocolVersion: 1,
        clientCapabilities: { elicitation: { form: {} } },
      }));
      if (init?.protocolVersion !== 1) throw new Problem("AGY did not negotiate ACP protocol version 1.");
      const session = record(await call("session/new", { cwd, mcpServers: [] }));
      sessionId = text(session?.sessionId);
      if (!sessionId) throw new Problem("AGY did not create an ACP session.");
      let config = session?.configOptions;
      const modeOption = select(config, "mode");
      if (config != null) {
        if (!modeOption || !offers(modeOption, mode)) throw new Problem("AGY did not advertise the required session mode.");
        modeConfigId = modeOption.id as string;
        config = record(await call("session/set_config_option", { sessionId, configId: modeConfigId, value: mode }))?.configOptions;
      } else {
        const modes = record(session?.modes);
        if (!array(modes?.availableModes).some((entry) => record(entry)?.id === mode)) {
          throw new Problem("AGY did not advertise the required session mode.");
        }
        await call("session/set_mode", { sessionId, modeId: mode });
      }
      if (!modePinned) throw new Problem("AGY did not confirm the required session mode.");
      if (model !== undefined) {
        const modelOption = select(config, "model");
        if (modelOption && offers(modelOption, model)) {
          const configId = modelOption.id as string;
          modelConfigId = configId;
          const confirmed = record(await call("session/set_config_option", { sessionId, configId, value: model }))?.configOptions;
          if (select(confirmed, "model", configId)?.currentValue !== model ||
            (modeConfigId && select(confirmed, "mode", modeConfigId)?.currentValue !== mode)) {
            throw new Problem("AGY did not confirm the requested model and pinned mode.");
          }
        } else if (array(record(session?.models)?.availableModels).some((entry) => record(entry)?.modelId === model)) {
          if (!record(await call("session/set_model", { sessionId, modelId: model }))) {
            throw new Problem("AGY did not confirm the requested model.");
          }
        } else {
          throw new Problem("AGY did not advertise the exact requested model.");
        }
      }
      if (result) return;
      clearTimeout(timeout);
      timeout = setTimeout(() => finish("AGY ACP task timed out."), TURN_TIMEOUT);
      turn = true;
      const response = record(await call("session/prompt", {
        sessionId,
        prompt: [{
          type: "text",
          text: `OpenCode delegated task. Stay within the task and its file scope. Keep the selected mode. Do not request credentials.\n\n${task}`,
        }],
      }));
      switch (response?.stopReason) {
        case "end_turn": return finish();
        case "cancelled": return finish("AGY task was cancelled.", false);
        case "refusal": return finish("AGY declined the task.", false);
        case "max_tokens":
        case "max_turn_requests": return finish("AGY reached its generation limit before completing the task.", false);
        default: return finish("AGY returned an invalid stop reason.", false);
      }
    })().catch((error: unknown) => finish(error instanceof Problem ? error.message : "AGY ACP failed."));
  });
}

function launch(executable: string, cwd: string) {
  return spawn(executable, ["acp"], { cwd, shell: false, stdio: ["pipe", "pipe", "ignore"] });
}
