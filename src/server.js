import express from "express";
import OpenAI from "openai";
import { apiError, ChatGPTError } from "./kit/errors.js";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { readFileSync } from "node:fs";
import { createBrowserSignIn, ensureMasterKey, serverVault } from "./auth.js";
import {
  one,
  run,
  setting,
  transaction,
  finish,
  cleanup,
  channelConcurrency,
} from "./db.js";
import { hash, fail, initAdmin, management } from "./admin.js";

const requestFields = new Set([
  "model",
  "input",
  "instructions",
  "max_output_tokens",
  "reasoning",
  "stream",
  "store",
  "client_metadata",
  "include",
  "prompt_cache_key",
  "text",
  "response_format",
  "temperature",
  "tools",
  "tool_choice",
  "parallel_tool_calls",
]);
const maxQueued = 32;

// SIWC does not support output token limits. Validate them at the proxy only.
function validateOutputLimits(limits) {
  for (const [name, value] of Object.entries(limits))
    if (value != null && (!Number.isSafeInteger(value) || value < 1))
      fail(400, name + " 须为正整数或 null");
}

// Both public entry points can accept client defaults, but SIWC uses the
// channel model's sampling settings and does not accept temperature.
function validateTemperature(value) {
  if (value != null && (!Number.isFinite(value) || value < 0 || value > 2))
    fail(400, "temperature 须为 0 到 2 之间的数字或 null");
}

// Chat Completions nests schema options; Responses expects them in text.format.
function responseFormat(format) {
  if (!format || typeof format !== "object" || Array.isArray(format))
    fail(400, "response_format 须为对象");
  const { type } = format;
  if (type === "text" || type === "json_object") return { type };
  if (type !== "json_schema") fail(400, "response_format.type 无效");
  const descriptor = format.json_schema;
  if (!descriptor || typeof descriptor !== "object" || Array.isArray(descriptor))
    fail(400, "response_format.json_schema 须为对象");
  const { name, schema, description, strict } = descriptor;
  if (typeof name !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(name) ||
      !schema || typeof schema !== "object" || Array.isArray(schema) ||
      (description !== undefined && typeof description !== "string") ||
      (strict != null && typeof strict !== "boolean"))
    fail(400, "response_format.json_schema 定义无效");
  return { type, name, schema, description, strict };
}

function prepare(b) {
  if (!b || Array.isArray(b) || typeof b !== "object")
    fail(400, "需要 JSON 对象");
  for (const key of Object.keys(b))
    if (!requestFields.has(key)) fail(400, "不支持参数 " + key);
  const { client_metadata, max_output_tokens, tools, response_format, temperature, ...body } = b;
  if (response_format != null) {
    if (body.text != null && (typeof body.text !== "object" || Array.isArray(body.text)))
      fail(400, "text 须为对象");
    if (body.text?.format != null)
      fail(400, "response_format 和 text.format 不能同时设置");
    body.text = { ...body.text, format: responseFormat(response_format) };
  }
  validateOutputLimits({ max_output_tokens });
  validateTemperature(temperature);
  if (client_metadata !== undefined &&
      (!client_metadata || typeof client_metadata !== "object" ||
        Array.isArray(client_metadata) ||
        Object.values(client_metadata).some((value) => typeof value !== "string")))
    fail(400, "client_metadata 须为字符串键值对象");
  if (tools !== undefined &&
      (!Array.isArray(tools) ||
        tools.some((tool) => !tool || typeof tool.type !== "string" || !tool.type)))
    fail(400, "tools 须为有效的工具定义数组");
  if (typeof b.model !== "string" || !b.model.trim() || b.model.length > 200)
    fail(400, "model 无效");
  if (b.store !== undefined && b.store !== false)
    fail(400, "store 只支持 false");
  if (b.stream !== undefined && typeof b.stream !== "boolean")
    fail(400, "stream 须为布尔值");
  if (b.instructions !== undefined && typeof b.instructions !== "string")
    fail(400, "instructions 须为文本");
  if (
    b.reasoning != null &&
    (typeof b.reasoning !== "object" || Array.isArray(b.reasoning))
  )
    fail(400, "reasoning 须为对象");
  const rawInput =
    typeof b.input === "string"
      ? [{ role: "user", content: b.input }]
      : b.input;
  if (!Array.isArray(rawInput) || !rawInput.length)
    fail(400, "input 须为文本或消息数组");
  const input = rawInput.map((item) =>
    item?.role === "system" && (item.type === undefined || item.type === "message")
      ? { ...item, role: "developer" }
      : item,
  );
  if (b.parallel_tool_calls !== undefined && typeof b.parallel_tool_calls !== "boolean")
    fail(400, "parallel_tool_calls 须为布尔值");
  for (const m of input) {
    if (m?.type === "additional_tools") {
      if (m.role !== "developer" || !Array.isArray(m.tools) || !m.tools.length)
        fail(400, "additional_tools 须包含开发者工具定义");
      continue;
    }
    if (m?.type === "reasoning") {
      if (!Array.isArray(m.summary))
        fail(400, "reasoning 输入项须包含 summary 数组");
      continue;
    }
    if (["function_call", "custom_tool_call", "function_call_output",
      "custom_tool_call_output"].includes(m?.type)) {
      if (typeof m.call_id !== "string" || !m.call_id)
        fail(400, "工具调用须包含 call_id");
      if (m.type.endsWith("_output") ?
        typeof m.output !== "string" && !Array.isArray(m.output) :
        typeof m.name !== "string" || !m.name ||
        typeof (m.type === "function_call" ? m.arguments : m.input) !== "string")
        fail(400, "工具调用内容无效");
      continue;
    }
    if (
      !m ||
      !["user", "developer", "assistant"].includes(m.role) ||
      (m.type && m.type !== "message")
    )
      fail(400, "input 包含无效消息角色或类型");
    if (
      typeof m.content !== "string" &&
      !(
        Array.isArray(m.content) &&
        m.content.every(
          (p) =>
            p &&
            ["input_text", "output_text", "input_image", "input_file"].includes(
              p.type,
            ),
        )
      )
    )
      fail(400, "input 消息内容无效");
  }
  // SIWC accepts unnamespaced client tools as a developer input item.
  const localTools = [], upstreamTools = [];
  for (const tool of tools ?? []) {
    const target = ["function", "custom"].includes(tool.type) ? localTools : upstreamTools;
    target.push(tool);
  }
  return {
    ...body,
    input: localTools.length
      ? [{ type: "additional_tools", role: "developer", tools: localTools }, ...input]
      : input,
    ...(upstreamTools.length ? { tools: upstreamTools } : {}),
    stream: true,
    store: false,
  };
}
function bodyJSON(b) {
  return JSON.stringify(b, (k, v) =>
    /^(authorization|api[_-]?key|access_token|refresh_token|id_token)$/i.test(k)
      ? "[已隐藏]"
      : k === "file_data" || (typeof v === "string" && v.startsWith("data:"))
        ? "[已省略内嵌数据]"
        : v,
  );
}
function chatCompletion(response) {
  const toolCalls = (response.output || [])
    .filter((item) => ["function_call", "custom_tool_call"].includes(item.type))
    .map((item) => item.type === "function_call"
      ? { id: item.call_id, type: "function",
          function: { name: item.name, arguments: item.arguments } }
      : { id: item.call_id, type: "custom",
          custom: { name: item.name, input: item.input } });
  const content = (response.output || [])
    .filter((item) => item.type === "message" && item.role === "assistant")
    .flatMap((item) => item.content || []);
  const text = content.filter((part) => part.type === "output_text")
    .map((part) => part.text).join("");
  const refusal = content.filter((part) => part.type === "refusal")
    .map((part) => part.refusal).join("");
  const usage = response.usage;
  const incomplete = response.incomplete_details?.reason;
  return {
    id: response.id,
    object: "chat.completion",
    created: response.created_at,
    model: response.model,
    choices: [{
      index: 0,
      message: {
        role: "assistant", content: text || null, refusal: refusal || null,
        ...(toolCalls.length && { tool_calls: toolCalls }),
      },
      finish_reason: incomplete === "max_output_tokens" ? "length" :
        incomplete === "content_filter" ? "content_filter" :
        toolCalls.length ? "tool_calls" : "stop",
    }],
    ...(usage && { usage: {
      prompt_tokens: usage.input_tokens,
      completion_tokens: usage.output_tokens,
      total_tokens: usage.total_tokens ?? usage.input_tokens + usage.output_tokens,
    } }),
  };
}

function chatInput(messages, tools) {
  if (!Array.isArray(messages) || !messages.length)
    fail(400, "messages 至少须含一条有效消息");
  const input = [];
  const callTypes = new Map();
  if (tools !== undefined) {
    if (!Array.isArray(tools)) fail(400, "tools 须为数组");
    const definitions = tools.map((tool) => {
      const type = tool?.type;
      const definition = tool?.[type];
      if (!["function", "custom"].includes(type) ||
          typeof definition?.name !== "string" || !definition.name)
        fail(400, "tools 须为有效的 function 或 custom 工具定义");
      return type === "function"
        ? { type, name: definition.name, description: definition.description,
            parameters: definition.parameters ?? null, strict: definition.strict ?? false }
        : { type, name: definition.name, description: definition.description,
            format: definition.format };
    });
    if (definitions.length)
      input.push({ type: "additional_tools", role: "developer", tools: definitions });
  }
  for (const message of messages) {
    const { role, content, tool_call_id, tool_calls } = message || {};
    if (!["system", "developer", "user", "assistant", "tool"].includes(role))
      fail(400, "messages 包含无效角色");
    if (tool_calls !== undefined && (role !== "assistant" || !Array.isArray(tool_calls)))
      fail(400, "tool_calls 须为 assistant 消息中的数组");
    if (role === "tool") {
      if (typeof tool_call_id !== "string" || !tool_call_id)
        fail(400, "tool 消息须包含 tool_call_id");
      const output = Array.isArray(content) && content.every(
        (part) => part?.type === "text" && typeof part.text === "string",
      ) ? content.map((part) => part.text).join("") : content;
      if (typeof output !== "string") fail(400, "tool 消息内容须为文本");
      input.push({
        type: callTypes.get(tool_call_id) === "custom"
          ? "custom_tool_call_output" : "function_call_output",
        call_id: tool_call_id,
        output,
      });
      continue;
    }
    const emptyContent = content == null || content === "" ||
      (Array.isArray(content) && content.length === 0);
    if (!emptyContent || !tool_calls?.length) {
      const converted = Array.isArray(content) ? content.map((part) => {
        if (part?.type === "text" && typeof part.text === "string")
          return { type: role === "assistant" ? "output_text" : "input_text",
            text: part.text, ...(role === "assistant" && { annotations: [] }) };
        if (role === "user" && part?.type === "image_url" &&
            typeof part.image_url?.url === "string")
          return { type: "input_image", image_url: part.image_url.url,
            detail: part.image_url.detail ?? "auto" };
        fail(400, "messages 包含不支持的内容类型");
      }) : content;
      if (typeof converted !== "string" && !Array.isArray(converted))
        fail(400, "messages 消息内容无效");
      input.push({ role: role === "system" ? "developer" : role, content: converted });
    }
    for (const call of tool_calls || []) {
      const { id, type } = call || {};
      const details = call?.[type];
      if (!["function", "custom"].includes(type) || typeof id !== "string" || !id ||
          typeof details?.name !== "string" || !details.name)
        fail(400, "assistant 消息包含无效工具调用");
      const field = type === "function" ? "arguments" : "input";
      if (typeof details[field] !== "string")
        fail(400, "工具调用参数须为字符串");
      callTypes.set(id, type);
      input.push({
        type: type === "function" ? "function_call" : "custom_tool_call",
        call_id: id, name: details.name, [field]: details[field],
      });
    }
  }
  return input;
}

function chatToolChoice(choice) {
  if (choice === undefined || ["auto", "none", "required"].includes(choice))
    return choice;
  const type = choice?.type;
  const name = choice?.[type]?.name;
  if (!["function", "custom"].includes(type) || typeof name !== "string" || !name)
    fail(400, "tool_choice 无效");
  return { type, name };
}
async function upstream(client, body, signal, onEvent) {
  return client.withSession(async (token, authSignal) => {
    const sdk = new OpenAI({
      apiKey: token,
      baseURL: "https://api.openai.com/v1",
      organization: null,
      project: null,
      maxRetries: 0,
      logLevel: "off",
      defaultHeaders: {
        authorization: "Bearer " + token,
        "openai-project": null,
        "openai-organization": null,
      },
      fetchOptions: { redirect: "error" },
    });
    try {
      const events = await sdk.responses.create(body, { signal: authSignal });
      for await (const event of events) if (await onEvent(event)) break;
    } catch (e) {
      if (e instanceof OpenAI.APIError)
        throw apiError(e.error || { code: e.code }, e.status, e.requestID);
      throw e;
    }
  }, signal);
}
function reason(e) {
  return (
    String(e?.code || "upstream_error")
      .replace(/[^a-zA-Z0-9_-]/g, "")
      .slice(0, 100) || "upstream_error"
  );
}

function checkKey(key) {
  if (!key?.enabled || (key.expires !== null && key.expires <= Date.now()))
    fail(403, "密钥已停用或到期", "key_inactive");
  if (key.quota !== null && key.used >= key.quota)
    fail(429, "累计额度已用完", "quota_exhausted");
}

function createInferenceQueue() {
  const waiting = [];
  const activeByKey = new Map();
  let active = 0;

  function dispatch() {
    if (!waiting.length) return;
    const limit = channelConcurrency();
    for (let index = 0; index < waiting.length; ) {
      const waiter = waiting[index];
      const keyId = waiter.keyId;
      const keyActive = activeByKey.get(keyId) || 0;
      try {
        waiter.signal.throwIfAborted();
        if (keyId != null) {
          const current = one(
            "SELECT enabled,expires,quota,used FROM keys WHERE id=?",
            keyId,
          );
          checkKey(current);
          // Keep quota accounting sequential for each limited key.
          if (current.quota !== null && keyActive > 0) {
            index++;
            continue;
          }
        }
        if (active >= limit) return;
      } catch (error) {
        waiting.splice(index, 1);
        waiter.reject(error);
        continue;
      }
      waiting.splice(index, 1);
      active++;
      activeByKey.set(keyId, keyActive + 1);
      waiter.resolve(() => {
        active--;
        const remaining = activeByKey.get(keyId) - 1;
        if (remaining) activeByKey.set(keyId, remaining);
        else activeByKey.delete(keyId);
        dispatch();
      });
    }
  }

  function enter(keyId, signal) {
    if (waiting.length >= maxQueued)
      fail(429, "渠道请求队列已满，请稍后重试", "channel_queue_full");
    return new Promise((resolve, reject) => {
      const waiter = {
        keyId,
        signal,
        resolve(release) {
          signal.removeEventListener("abort", cancel);
          resolve(release);
        },
        reject(error) {
          signal.removeEventListener("abort", cancel);
          reject(error);
        },
      };
      function cancel() {
        const index = waiting.indexOf(waiter);
        if (index !== -1) waiting.splice(index, 1);
        waiter.reject(signal.reason);
        dispatch();
      }
      waiting.push(waiter);
      signal.addEventListener("abort", cancel, { once: true });
      dispatch();
    });
  }
  return { enter, dispatch };
}

export function createApp(
  client,
  send = upstream,
  browserSignIn = createBrowserSignIn(),
) {
  const app = express();
  const queue = createInferenceQueue();
  app.disable("x-powered-by");
  app.get("/auth/callback", browserSignIn.callback);
  app.use(express.json({ limit: "8mb" }));
  app.use((req, res, next) => {
    res.set({
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      "Content-Security-Policy":
        "default-src 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'",
    });
    next();
  });
  app.get("/healthz", (req, res) => res.json({ ok: true }));
  function authorize(req, res, next) {
    const token = req.headers.authorization?.match(/^Bearer (\S+)$/i)?.[1];
    const key =
      token &&
      one(
        "SELECT k.*,u.name username FROM keys k JOIN users u ON u.id=k.user_id WHERE digest=?",
        hash(token),
      );
    if (!key) fail(401, "代理密钥无效", "invalid_api_key");
    req.key = key;
    next();
  }
  app.get("/v1/models", authorize, async (req, res) => {
    checkKey(req.key);
    res.json({
      object: "list",
      data: (await client.listModels()).map((m) => ({
        id: m.slug,
        object: "model",
        created: 0,
        owned_by: "openai",
      })),
    });
  });
  async function inference(req, res) {
    const id = randomUUID(),
      ts = Date.now(),
      k = req.key,
      b = req.body || {},
      abort = new AbortController();
    const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(180000)]);
    res.set("x-request-id", id);
    res.on("close", () => {
      if (!res.writableEnded) abort.abort();
    });
    transaction(() => {
      run(
        "INSERT INTO logs(id,ts,channel,username,key_id,keyname,model,stream,status) VALUES(?,?,?,?,?,?,?,?,?)",
        id,
        ts,
        setting("channel"),
        k?.username || "管理员",
        k?.id || null,
        k?.name || "渠道测试",
        String(b.model || "").slice(0, 200),
        Number(b.stream === true),
        "running",
      );
      run("INSERT INTO bodies(id,request) VALUES(?,?)", id, bodyJSON(b));
    });
    let release;
    let started = false,
      done = false,
      outcome = { status: "failed", partial: "" };
    async function write(event) {
      if (!res.headersSent) {
        res.set({
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": req.method === "GET" ? "no-store" : "no-cache",
          "X-Accel-Buffering": "no",
        });
        res.flushHeaders();
      }
      if (
        !res.write(
          "event: " + event.type + "\ndata: " + JSON.stringify(event) + "\n\n",
        )
      )
        await once(res, "drain", { signal });
    }
    try {
      if (k) checkKey(k);
      const body = prepare(b);
      release = await queue.enter(k?.id, signal);
      signal.throwIfAborted();
      if (k) {
        run("UPDATE keys SET last_use=? WHERE id=?", Date.now(), k.id);
      }
      started = true;
      await send(client, body, signal, async (event) => {
        if (done) return true;
        if (event.type === "response.output_text.delta") {
          outcome.first ??= Date.now() - ts;
          outcome.partial += event.delta;
        }
        const terminal = [
          "response.completed",
          "response.failed",
          "response.incomplete",
          "error",
        ].includes(event.type);
        if (terminal) {
          done = true;
          outcome.response = event.response;
          outcome.status =
            event.type === "response.completed"
              ? "completed"
              : event.type === "response.incomplete"
                ? "incomplete"
                : "failed";
          outcome.error =
            event.response?.error?.code ||
            event.error?.code ||
            event.code ||
            event.response?.incomplete_details?.reason;
          finish(id, outcome);
        }
        if (b.stream) await write(event);
        return terminal;
      });
      if (!done) fail(502, "上游流未返回终止事件", "stream_interrupted");
      if (b.stream) res.end();
      else if (outcome.status === "failed")
        fail(
          /limit|quota/.test(outcome.error || "") ? 429 : 502,
          "上游请求失败",
          outcome.error || "upstream_error",
        );
      else res.json(res.locals.chatCompletion
        ? chatCompletion(outcome.response)
        : outcome.response);
    } catch (e) {
      const code = reason(e);
      if (!done) {
        outcome.status = abort.signal.aborted
          ? "disconnected"
          : !started
            ? "rejected"
            : code === "stream_interrupted"
              ? "interrupted"
              : "failed";
        outcome.error = started ? code : e.message;
        if (started && !abort.signal.aborted && e instanceof ChatGPTError &&
            (e.status !== undefined || e.responseShape !== undefined)) {
          // Only keep the kit's sanitized diagnostic fields, never the SDK
          // error body or the upstream's raw message (which may echo input).
          outcome.upstreamError = {
            code,
            http_status: e.status,
            request_id: e.requestId,
            param: e.param,
            hint: e.message,
            response_shape: e.responseShape,
          };
        }
        finish(id, outcome);
      }
      if (!res.destroyed) {
        if (code === "channel_queue_full") res.set("Retry-After", "2");
        const status = !started
          ? e.name === "TimeoutError"
            ? 504
            : e.status || 400
          : /quota|limit/.test(code)
            ? 429
            : e.status >= 400 && e.status < 600
              ? e.status
              : 502;
        const error = {
          type: code,
          code,
          message: started ? "上游调用失败 (" + code + ")" : e.message,
        };
        if (res.headersSent)
          res.end(
            "event: error\ndata: " +
              JSON.stringify({ ...error, type: "error" }) +
              "\n\n",
          );
        else res.status(status).json({ error });
      }
    } finally {
      release?.();
    }
  }
  app.get("/v1/responses", (req, res, next) => {
    res.set("Cache-Control", "no-store");
    if (req.method === "GET" && Object.keys(req.query).length)
      return next("route");
    res.json({
      endpoint: "/v1/responses",
      base_url_path: "/v1",
      method: "POST",
      methods: ["GET", "POST"],
      authorization: "Bearer <代理 API Key>",
      content_type: "application/json",
      required_fields: ["model", "input"],
      get_query: ["model", "input", "instructions", "stream"],
    });
  });
  app.get("/v1/responses", authorize, (req, res) => {
    const { model, input, instructions, stream, ...unknown } = req.query;
    if (Object.keys(unknown).length)
      fail(400, "不支持查询参数 " + Object.keys(unknown)[0]);
    if (typeof model !== "string" || typeof input !== "string" ||
        (instructions !== undefined && typeof instructions !== "string"))
      fail(400, "model 和 input 必须提供一次，instructions 最多提供一次");
    if (stream !== undefined && stream !== "true" && stream !== "false")
      fail(400, "stream 须为 true 或 false");
    req.body = { model, input, instructions, stream: stream === "true" };
    return inference(req, res);
  });
  app.post("/v1/responses", authorize, inference);
  app.post("/v1/chat/completions", authorize, (req, res) => {
    const {
      model, messages, stream, temperature, tools, tool_choice, parallel_tool_calls,
      max_output_tokens, max_completion_tokens, max_tokens, response_format, ...unknown
    } = req.body || {};
    if (Object.keys(unknown).length)
      fail(400, "不支持参数 " + Object.keys(unknown)[0]);
    if (stream !== undefined && stream !== false)
      fail(400, "此 Chat Completions 接口仅支持非流式请求");
    validateTemperature(temperature);
    validateOutputLimits({ max_output_tokens, max_completion_tokens, max_tokens });
    // The upstream channel uses the selected model's default sampling settings.
    req.body = {
      model,
      input: chatInput(messages, tools),
      ...(response_format !== undefined ? { response_format } : {}),
      tool_choice: chatToolChoice(tool_choice),
      parallel_tool_calls,
    };
    res.locals.chatCompletion = true;
    return inference(req, res);
  });
  app.use(
    "/admin/api",
    management(client, inference, browserSignIn, queue.dispatch),
  );
  app.get("/", (req, res) => res.redirect("/admin"));
  app.use(express.static(resolve("public")));
  app.get(["/admin", "/admin/"], (req, res) =>
    res.sendFile(resolve("public/index.html")),
  );
  app.use((e, req, res, next) => {
    const code = reason(e);
    const status = e.status >= 400 && e.status < 600 ? e.status : 500;
    res.status(status).json({
      error: {
        message:
          status < 500 && !e.body ? e.message : "操作失败 (" + code + ")",
        code,
      },
    });
  });
  return app;
}
async function main() {
  if (process.argv[2] === "init-admin") {
    const pwd = readFileSync(0, "utf8").trim();
    initAdmin(pwd);
    console.log("管理密码已设置");
    return;
  }
  const browserSignIn = createBrowserSignIn();
  ensureMasterKey();
  const { store, client } = serverVault(browserSignIn.options);
  await store.withLock(() => store.getHostId());
  run(
    "UPDATE logs SET status='interrupted',error='server_restarted' WHERE status='running'",
  );
  cleanup();
  setInterval(cleanup, 3600000).unref();
  createApp(client, upstream, browserSignIn).listen(
    Number(process.env.PORT || 8080),
    process.env.BIND || "127.0.0.1",
    () => console.log("Responses Console ready"),
  );
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
)
  main().catch((e) => {
    console.error(e.message);
    process.exitCode = 1;
  });
