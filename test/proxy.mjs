import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import OpenAI from "openai";
const exec = promisify(execFile);
test("Responses transport, management, quota and retention with a legacy log schema", async (t) => {
  process.env.DATA_DIR = mkdtempSync(join(tmpdir(), "responses-test-"));
  const { initAdmin } = await import("../dist/admin.js");
  const { db, all, one, run, cleanup, finish } = await import("../dist/db.js");
  const { createApp } = await import("../dist/server.js");
  db.exec(
    "ALTER TABLE logs ADD COLUMN cost REAL; ALTER TABLE logs ADD COLUMN price TEXT;",
  );
  const client = {
    listModels: async () => [{ slug: "test-model" }],
    getSession: async () => ({ status: "disconnected", sharing: false }),
    withSession: (fn, signal) => fn("test-oauth-secret", signal),
  };
  const native = globalThis.fetch;
  const limitFields = ["max_output_tokens", "max_completion_tokens", "max_tokens"];
  let calls = 0;
  let finishHeld;
  const responseTool = {
    type: "function", name: "get_status", description: "Get the status",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    strict: true,
  };
  const webSearch = { type: "web_search", external_web_access: true };
  const textFormat = {
    format: { type: "json_schema", name: "status", strict: true, schema: {
      type: "object", properties: { status: { type: "string" } },
      required: ["status"], additionalProperties: false,
    } },
  };
  const structuredFormats = new Map([
    ["Return a JSON object", { format: { type: "json_object" } }],
    ["Return JSON matching the schema", { format: {
      ...textFormat.format, strict: false, description: "Status result",
    } }],
    ["Plain text format", { format: { type: "text" } }],
    ["Native text settings with legacy JSON format", {
      verbosity: "low", format: { type: "json_object" },
    }],
  ]);
  globalThis.fetch = async (url, opts) => {
    if (!String(url).startsWith("https://api.openai.com/v1/responses"))
      return native(url, opts);
    calls++;
    const b = JSON.parse(opts.body),
      content = b.input.at(-1).content,
      prompt = Array.isArray(content) ? content[0]?.text : content;
    assert.equal(b.store, false);
    assert.equal(b.stream, true);
    assert.ok(Array.isArray(b.input));
    assert.equal("response_format" in b, false);
    assert.equal("temperature" in b, false);
    if (prompt === "Legacy Responses client")
      assert.deepEqual(b.input.slice(0, -1), [
        { role: "developer", content: "Follow these instructions." },
        { type: "message", role: "developer",
          content: [{ type: "input_text", text: "Keep this constraint." }] },
      ]);
    if (structuredFormats.has(prompt))
      assert.deepEqual(b.text, structuredFormats.get(prompt));
    if (prompt === "Null format") assert.equal("text" in b, false);
    for (const field of limitFields)
      assert.equal(field in b, false, `SIWC must not receive ${field}`);
    if (prompt === "reason") assert.deepEqual(b.reasoning, { effort: "low" });
    if (["Codex JSON", "Codex tools"].includes(prompt)) {
      assert.equal("client_metadata" in b, false);
      assert.deepEqual(b.include, ["reasoning.encrypted_content"]);
      assert.equal(b.prompt_cache_key, "test-thread");
      assert.equal(b.tool_choice, "auto");
    }
    if (prompt === "Codex JSON") {
      assert.deepEqual(b.text, textFormat);
      assert.equal("tools" in b, false);
    }
    if (prompt === "mock-upstream-invalid")
      return Response.json(
        { error: { code: null, type: "invalid_request_error",
          param: "input[0].tools[0].parameters", message: "private input echoed here" } },
        { status: 400, headers: { "x-request-id": "req_mock_invalid" } },
      );
    if (prompt === "http-limit")
      return Response.json(
        { error: { code: "subscription_sharing_usage_limit_exceeded" } },
        { status: 429 },
      );
    const response = {
      id: "resp_demo",
      object: "response",
      created_at: 1,
      model: b.model,
      status: "completed",
      output: [
        {
          id: "msg_demo",
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "OK", annotations: [] }],
          status: "completed",
        },
      ],
      usage: {
        input_tokens: 386,
        input_tokens_details: { cached_tokens: prompt === "cached" ? 100 : 0 },
        output_tokens: 11,
        total_tokens: 397,
      },
    };
    if (structuredFormats.get(prompt)?.format.type.startsWith("json_"))
      response.output[0].content[0].text = '{"status":"ok"}';
    if (prompt === "Call tools") {
      assert.equal(b.tool_choice, "required");
      assert.equal(b.parallel_tool_calls, true);
      assert.deepEqual(b.input[0], {
        type: "additional_tools", role: "developer",
        tools: [
          { type: "function", name: "get_status", parameters: null, strict: false },
          { type: "custom", name: "read_note", format: { type: "text" } },
        ],
      });
      response.output = [
        { type: "function_call", id: "fc_1", call_id: "call_1",
          name: "get_status", arguments: "{}" },
        { type: "custom_tool_call", id: "ctc_2", call_id: "call_2",
          name: "read_note", input: "summary" },
      ];
    }
    if (prompt === "Codex tools") {
      assert.deepEqual(b.tools, [webSearch]);
      assert.deepEqual(b.input[0], {
        type: "additional_tools", role: "developer", tools: [responseTool],
      });
      response.output = [{
        type: "function_call", id: "fc_codex", call_id: "call_codex",
        name: "get_status", arguments: "{}",
      }];
    }
    if (b.input.at(-1).call_id === "call_codex") {
      assert.deepEqual(b.input.slice(-3), [
        { type: "reasoning", summary: [], encrypted_content: "test-encrypted-content" },
        { type: "function_call", call_id: "call_codex",
          name: "get_status", arguments: "{}" },
        { type: "function_call_output", call_id: "call_codex",
          output: [{ type: "input_text", text: "ready" }] },
      ]);
    }
    if (b.input.at(-1).type === "custom_tool_call_output") {
      assert.equal(b.tool_choice, "none");
      assert.deepEqual(b.input.slice(-4), [
        { type: "function_call", call_id: "call_1", name: "get_status", arguments: "{}" },
        { type: "custom_tool_call", call_id: "call_2", name: "read_note", input: "summary" },
        { type: "function_call_output", call_id: "call_1", output: "ready" },
        { type: "custom_tool_call_output", call_id: "call_2", output: "done" },
      ]);
    }
    const event = (type, fields) =>
      new TextEncoder().encode(
        "event: " +
          type +
          "\ndata: " +
          JSON.stringify({ type, ...fields }) +
          "\n\n",
      );
    return new Response(
      new ReadableStream({
        async start(c) {
          if (prompt === "Codex tools") {
            c.enqueue(event("response.output_item.done", { item: response.output[0] }));
          } else {
            c.enqueue(event("response.output_text.delta", {
              delta: structuredFormats.get(prompt)?.format.type.startsWith("json_")
                ? '{"status":"ok"}' : "OK",
            }));
          }
          if (prompt === "hold")
            await new Promise((resolve) => {
              finishHeld = resolve;
            });
          else await delay(60);
          try {
            if (prompt !== "interrupt") {
              if (prompt === "failed") {
                response.status = "failed";
                response.error = {
                  code: "subscription_sharing_usage_limit_exceeded",
                };
              }
              if (prompt === "incomplete") response.status = "incomplete";
              c.enqueue(event("response." + response.status, { response }));
            }
            c.close();
          } catch {}
        },
      }),
      { headers: { "content-type": "text/event-stream" } },
    );
  };
  initAdmin("mock-password-test");
  const srv = createApp(client).listen(0, "127.0.0.1");
  await once(srv, "listening");
  const base = "http://127.0.0.1:" + srv.address().port;
  t.after(async () => {
    globalThis.fetch = native;
    srv.closeAllConnections();
    await new Promise((r) => srv.close(r));
    db.close();
    rmSync(process.env.DATA_DIR, { recursive: true, force: true });
  });
  let cookie = "";
  const responsesInfo = await native(base + "/v1/responses");
  assert.equal(responsesInfo.status, 200);
  const info = await responsesInfo.json();
  assert.equal(info.method, "POST");
  assert.equal(info.base_url_path, "/v1");
  const admin = (path, data, method) =>
    native(base + "/admin/api/" + path, {
      method: method || (data ? "POST" : "GET"),
      headers: { "content-type": "application/json", cookie },
      body: data && JSON.stringify(data),
    });
  assert.equal((await admin("users")).status, 401);
  cookie = (await admin("login", { password: "mock-password-test" })).headers
    .get("set-cookie")
    .split(";")[0];
  await admin("users", { name: "tinsiag" });
  await admin("channel", { name: "devin" }, "PUT");
  const key = async (name, quota) =>
    (await (await admin("keys", { user_id: 1, name, quota })).json()).token;
  const a = await key("模型测试", 390),
    b = await key("第二把", null),
    limited = await key("限制并发的额度密钥", 390);
  const sdk = (k) =>
    new OpenAI({ baseURL: base + "/v1", apiKey: k, maxRetries: 0 });
  const request = (k, input, extra = {}) =>
    sdk(k).responses.create({ model: "test-model", input, ...extra });
  assert.equal((await admin("prices")).status, 404);
  assert.equal((await sdk(a).models.list()).data[0].id, "test-model");
  assert.equal((await (await admin("channel")).json()).concurrency, 4);
  assert.equal((await request(a, "hello")).output_text, "OK");
  await assert.rejects(request(a, "again"), (e) => e.status === 429);
  const early = one("SELECT * FROM logs WHERE status='completed'");
  assert.equal(early.cost, null);
  run("UPDATE logs SET cost=0.01, price='legacy' WHERE id=?", early.id);
  finish(early.id, { status: "failed" });
  assert.equal(one("SELECT used FROM keys WHERE id=1").used, 397);
  await t.test("Responses accepts output limits for JSON and SSE without forwarding them", async () => {
    for (const max_output_tokens of [1, null]) {
      const result = await request(b, "Reply OK", { max_output_tokens });
      assert.equal(result.output_text, "OK");
    }
    const events = await Array.fromAsync(await request(b, "Reply OK", {
      stream: true, max_output_tokens: 16,
    }));
    assert.equal(events.at(-1).type, "response.completed");
  });
  const stream = await request(b, "stream", { stream: true });
  const iter = stream[Symbol.asyncIterator]();
  assert.equal((await iter.next()).value.delta, "OK");
  assert.equal(
    (await request(b, "reason", { reasoning: { effort: "low" } })).output_text,
    "OK",
  );
  assert.equal((await iter.next()).value.type, "response.completed");
  await iter.return();
  const codexFields = {
    stream: true,
    store: false,
    client_metadata: { thread_id: "test-thread", "x-codex-turn-metadata": "{}" },
    include: ["reasoning.encrypted_content"],
    prompt_cache_key: "test-thread",
    tool_choice: "auto",
  };
  const codexInput = (content) => [
    { type: "message", role: "developer", id: "msg_dev",
      content: [{ type: "input_text", text: "Test conversation" }] },
    { type: "message", role: "user", id: "msg_user",
      content: [{ type: "input_text", text: content }] },
  ];
  const codexJSON = await request(b, codexInput("Codex JSON"), {
    ...codexFields, tools: [], parallel_tool_calls: false, text: textFormat,
  });
  const jsonEvents = await Array.fromAsync(codexJSON);
  assert.equal(jsonEvents.at(-1).type, "response.completed");
  const codexTools = await request(b, codexInput("Codex tools"), {
    ...codexFields, tools: [responseTool, webSearch], parallel_tool_calls: true,
  });
  const toolEvents = await Array.fromAsync(codexTools);
  assert.equal(toolEvents[0].type, "response.output_item.done");
  assert.equal(toolEvents[0].item.call_id, "call_codex");
  assert.equal(toolEvents.at(-1).type, "response.completed");
  const { id: itemId, ...toolCall } = toolEvents[0].item;
  const codexFollowUp = await request(b, [
    ...codexInput("Codex tools"),
    { type: "reasoning", summary: [], encrypted_content: "test-encrypted-content" },
    toolCall,
    { type: "function_call_output", call_id: toolCall.call_id,
      output: [{ type: "input_text", text: "ready" }] },
  ], { ...codexFields, tools: [responseTool, webSearch] });
  const followUpEvents = await Array.fromAsync(codexFollowUp);
  assert.equal(followUpEvents[0].delta, "OK");
  assert.equal(followUpEvents.at(-1).type, "response.completed");
  const setConcurrency = (concurrency) =>
    admin("channel", { name: "devin", concurrency }, "PUT");
  assert.equal((await setConcurrency(17)).status, 400);
  assert.equal((await setConcurrency(1)).status, 200);
  async function waitQueued(prompt) {
    for (let i = 0; i < 50; i++) {
      if (
        one(
          "SELECT 1 FROM logs l JOIN bodies b USING(id) WHERE l.status='running' AND json_extract(b.request,'$.input')=?",
          prompt,
        )
      )
        return;
      await delay(10);
    }
    assert.fail("The waiting request was not logged");
  }
  const hold = (await request(b, "hold", { stream: true }))[
    Symbol.asyncIterator
  ]();
  assert.equal((await hold.next()).value.delta, "OK");
  const beforeQueue = calls;
  const queued = request(b, "queued");
  await waitQueued("queued");
  assert.equal(calls, beforeQueue);
  assert.equal((await setConcurrency(2)).status, 200);
  assert.equal((await queued).output_text, "OK");
  finishHeld();
  assert.equal((await hold.next()).value.type, "response.completed");
  await hold.return();

  const finiteHold = (await request(limited, "hold", { stream: true }))[
    Symbol.asyncIterator
  ]();
  await finiteHold.next();
  const beforeFinite = calls;
  const refused = assert.rejects(
    request(limited, "after-quota"),
    (e) => e.status === 429 && e.code === "quota_exhausted",
  );
  await waitQueued("after-quota");
  assert.equal(calls, beforeFinite);
  finishHeld();
  await finiteHold.next();
  await refused;
  assert.equal(calls, beforeFinite);
  await finiteHold.return();
  await request(b, [
    { role: "user", content: "one" },
    { role: "assistant", content: "two" },
    { role: "user", content: "cached" },
  ]);
  assert.equal(one("SELECT cached FROM logs WHERE cached=100").cached, 100);
  await assert.rejects(request(b, "interrupt"), (e) => e.status === 502);
  await assert.rejects(request(b, "failed"), (e) => e.status === 429);
  await assert.rejects(request(b, "http-limit"), (e) => e.status === 429);
  assert.equal((await request(b, "incomplete")).status, "incomplete");
  await assert.rejects(
    request(b, "bad", { store: true }),
    (e) => e.status === 400,
  );
  const before = calls;
  await admin("keys/2", { enabled: true, quota: null, expires: 1 }, "PUT");
  await assert.rejects(request(b, "expired"), (e) => e.status === 403);
  await admin("keys/2", { enabled: false, quota: null }, "PUT");
  await assert.rejects(request(b, "disabled"), (e) => e.status === 403);
  assert.equal(before, calls);
  await admin("keys/2", { enabled: true, quota: null }, "PUT");
  const raw = await exec("curl", [
    "-fsSN",
    base + "/v1/responses",
    "-H",
    "Authorization: Bearer " + b,
    "--json",
    JSON.stringify({ model: "test-model", input: "curl", stream: true }),
  ]);
  assert.match(raw.stdout, /event: response.completed/);
  const getUrl = new URL(base + "/v1/responses");
  getUrl.search = new URLSearchParams({ model: "test-model", input: "GET + 中文" });
  const headers = { Authorization: "Bearer " + b };
  const beforeGet = calls;
  assert.equal((await native(getUrl)).status, 401);
  assert.equal((await native(getUrl, { method: "HEAD", headers })).status, 200);
  assert.equal(calls, beforeGet);
  const getResponse = await native(getUrl, { headers });
  assert.equal(getResponse.status, 200);
  assert.equal(getResponse.headers.get("cache-control"), "no-store");
  assert.equal((await getResponse.json()).output[0].content[0].text, "OK");
  assert.equal(calls, beforeGet + 1);
  getUrl.searchParams.set("stream", "true");
  const getStream = await native(getUrl, { headers });
  assert.equal(getStream.headers.get("cache-control"), "no-store");
  assert.match(await getStream.text(), /event: response.completed/);
  getUrl.searchParams.append("input", "duplicate");
  assert.equal((await native(getUrl, { headers })).status, 400);
  assert.equal(calls, beforeGet + 2);
  const chatUrl = base + "/v1/chat/completions";
  const chatBody = {
    model: "test-model",
    temperature: 0.1,
    messages: [
      { role: "system", content: "Give a short answer." },
      { role: "user", content: "OCS compatibility test" },
    ],
  };
  const chat = (token, body = chatBody) => native(chatUrl, {
    method: "POST",
    headers: {
      Authorization: "Bearer " + token,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
  assert.equal((await chat("invalid")).status, 401);
  assert.equal((await chat(a)).status, 429);
  const chatResponse = await chat(b);
  assert.equal(chatResponse.status, 200);
  const chatResult = await chatResponse.json();
  assert.equal(chatResult.object, "chat.completion");
  assert.equal(chatResult.choices[0].message.content, "OK");
  assert.equal(chatResult.choices[0].finish_reason, "stop");
  assert.equal(chatResult.usage.total_tokens, 397);
  const forwardedChat = JSON.parse(one(
    "SELECT request FROM bodies WHERE id=?",
    chatResponse.headers.get("x-request-id"),
  ).request);
  assert.equal(forwardedChat.input[0].role, "developer");
  assert.equal(forwardedChat.input[0].content, "Give a short answer.");
  await t.test("Chat accepts output limit aliases without forwarding them", async () => {
    for (const field of limitFields) {
      const response = await chat(b, { ...chatBody, [field]: 1 });
      const data = await response.json();
      assert.equal(response.status, 200, data.error?.message);
      assert.equal(data.choices[0].message.content, "OK");
    }
  });
  await t.test("Chat translates structured output options and returns JSON as a string", async () => {
    const { type, ...json_schema } = structuredFormats.get(
      "Return JSON matching the schema",
    ).format;
    for (const [content, response_format, expected] of [
      ["Return a JSON object", { type: "json_object" }, '{"status":"ok"}'],
      ["Return JSON matching the schema", { type, json_schema }, '{"status":"ok"}'],
      ["Plain text format", { type: "text" }, "OK"],
      ["Null format", null, "OK"],
    ]) {
      const response = await chat(b, {
        ...chatBody, messages: [{ role: "user", content }], response_format,
      });
      const data = await response.json();
      assert.equal(response.status, 200, data.error?.message);
      assert.equal(data.choices[0].message.content, expected);
    }
  });
  await t.test("Responses translates legacy format without losing native text settings", async () => {
    const result = await request(b, "Native text settings with legacy JSON format", {
      text: { verbosity: "low" }, response_format: { type: "json_object" },
    });
    assert.equal(result.output_text, '{"status":"ok"}');
    assert.equal((await request(b, "Null format", { response_format: null })).output_text, "OK");
  });
  await t.test("Invalid or conflicting formats are rejected before forwarding", async () => {
    const before = calls;
    for (const response_format of [
      "json", [], { type: "unsupported" }, { type: "json_schema" },
      { type: "json_schema", json_schema: { name: "missing-schema" } },
      { type: "json_schema", json_schema: { name: "bad", schema: {}, strict: "true" } },
    ]) {
      const response = await chat(b, { ...chatBody, response_format });
      assert.equal(response.status, 400);
      assert.match((await response.json()).error.message, /response_format/);
    }
    await assert.rejects(request(b, "ambiguous", {
      text: textFormat, response_format: { type: "json_object" },
    }), (e) => e.status === 400 && e.message.includes("text.format"));
    assert.equal(calls, before);
  });
  await t.test("Invalid output limits and unknown options are rejected before inference", async () => {
    const before = calls;
    for (const value of [0, -1, 1.5, "16", true, Number.MAX_SAFE_INTEGER + 1]) {
      await assert.rejects(request(b, "bad", { max_output_tokens: value }),
        (e) => e.status === 400 && e.message.includes("max_output_tokens"));
    }
    for (const field of [...limitFields, "unknown"]) {
      const response = await chat(b, { ...chatBody, [field]: -1 });
      assert.equal(response.status, 400);
      assert.ok((await response.json()).error.message.includes(field));
    }
    assert.equal(calls, before);
  });
  await t.test("Upstream errors retain safe diagnostics only in admin details", async () => {
    const response = await chat(b, {
      ...chatBody, messages: [{ role: "user", content: "mock-upstream-invalid" }],
    });
    assert.equal(response.status, 400);
    const publicError = await response.json();
    assert.equal(publicError.error.code, "api_error");
    for (const secret of ["req_mock_invalid", "private input echoed here", "input[0].tools"])
      assert.ok(!JSON.stringify(publicError).includes(secret));
    const path = "logs/" + response.headers.get("x-request-id");
    const record = await (await admin(path)).json();
    const reply = JSON.parse(record.reply);
    assert.equal(record.error, "api_error");
    assert.equal(reply.partial, "");
    assert.equal(reply.upstream_error.http_status, 400);
    assert.equal(reply.upstream_error.request_id, "req_mock_invalid");
    assert.equal(reply.upstream_error.param, "input[0].tools[0].parameters");
    assert.match(reply.upstream_error.hint, /rejected.*input/i);
    assert.ok(!record.reply.includes("private input echoed here"));
  });
  await t.test("Responses tolerates client sampling defaults and converts system messages", async () => {
    const result = await request(b, [
      { role: "system", content: "Follow these instructions." },
      { type: "message", role: "system",
        content: [{ type: "input_text", text: "Keep this constraint." }] },
      { role: "user", content: "Legacy Responses client" },
    ], { temperature: 0.2 });
    assert.equal(result.output_text, "OK");
    assert.equal((await request(b, "Use defaults", { temperature: null })).output_text, "OK");
    const before = calls;
    for (const temperature of [-0.01, 2.01, "0.2", false]) {
      await assert.rejects(request(b, "invalid", { temperature }),
        (e) => e.status === 400 && e.message.includes("temperature"));
    }
    assert.equal(calls, before);
  });
  const toolRequest = {
    model: "test-model",
    max_output_tokens: 16,
    messages: [{ role: "user", content: "Call tools" }],
    tools: [
      { type: "function", function: { name: "get_status" } },
      { type: "custom", custom: { name: "read_note", format: { type: "text" } } },
    ],
    tool_choice: "required",
    parallel_tool_calls: true,
  };
  const toolResponse = await chat(b, toolRequest);
  assert.equal(toolResponse.status, 200);
  const [toolChoice] = (await toolResponse.json()).choices;
  assert.equal(toolChoice.finish_reason, "tool_calls");
  assert.equal(toolChoice.message.content, null);
  assert.deepEqual(toolChoice.message.tool_calls, [
    { id: "call_1", type: "function", function: { name: "get_status", arguments: "{}" } },
    { id: "call_2", type: "custom", custom: { name: "read_note", input: "summary" } },
  ]);
  const followUp = await chat(b, {
    ...toolRequest,
    tool_choice: "none",
    messages: [
      ...toolRequest.messages,
      toolChoice.message,
      { role: "tool", tool_call_id: "call_1", content: "ready" },
      { role: "tool", tool_call_id: "call_2", content: [{ type: "text", text: "done" }] },
    ],
  });
  assert.equal(followUp.status, 200);
  assert.equal((await followUp.json()).choices[0].message.content, "OK");
  const invalidTools = await chat(b, { ...toolRequest, tools: [{}] });
  assert.equal(invalidTools.status, 400);
  if (process.env.PYTHON_E2E) {
    const result = await exec(
      "uv",
      [
        "run",
        "--with",
        "openai",
        "--with",
        "playwright",
        "python",
        "test/client.py",
        base,
        b,
      ],
      { timeout: 150000 },
    );
    assert.match(result.stdout, /Browser and Python SDK passed/);
  }
  const logs = await (await admin("logs?user=tinsiag&status=completed")).json();
  assert.ok(logs.total >= 3);
  assert.ok(logs.rows.every((row) => !("cost" in row) && !("price" in row)));
  const stats = await (await admin("stats")).json();
  assert.equal("cost" in stats.summary, false);
  const detail = await (await admin("logs/" + early.id)).json();
  assert.equal("cost" in detail, false);
  assert.equal("price" in detail, false);
  assert.match(detail.request, /hello/);
  assert.match(detail.reply, /OK/);
  run("UPDATE logs SET ts=0 WHERE id=?", early.id);
  cleanup();
  assert.equal(one("SELECT id FROM bodies WHERE id=?", early.id), undefined);
  assert.equal(one("SELECT input FROM logs WHERE id=?", early.id).input, 386);
  assert.equal(
    one("SELECT input FROM logs WHERE status='interrupted'").input,
    null,
  );
  assert.ok(
    !JSON.stringify(all("SELECT * FROM bodies")).includes("test-oauth-secret"),
  );
});
