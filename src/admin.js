import { Router } from "express";
import {
  randomBytes,
  createHash,
  scryptSync,
  timingSafeEqual,
} from "node:crypto";
import {
  all,
  one,
  run,
  setting,
  set,
  transaction,
  channelConcurrency,
  maxChannelConcurrency,
} from "./db.js";
export const hash = (value) => createHash("sha256").update(value).digest("hex");
export function fail(status, message, code = "invalid_request_error") {
  throw Object.assign(Error(message), { status, code });
}
function name(value) {
  if (typeof value !== "string" || !value.trim() || value.length > 120)
    fail(400, "名称须为 1–120 字符");
  return value.trim();
}
function integer(n) {
  if (!Number.isSafeInteger(n) || n < 0) fail(400, "需要非负整数");
  return n;
}
export function initAdmin(password, firstRun = false) {
  if (typeof password !== "string" || password.length < 12 || password.length > 1024)
    fail(400, "管理密码须为 12–1024 个字符");
  const salt = randomBytes(16).toString("hex");
  transaction(() => {
    if (firstRun && setting("admin"))
      fail(409, "管理员已初始化，请登录", "admin_already_initialized");
    set("admin", salt + "." + scryptSync(password, salt, 64).toString("hex"));
    run("DELETE FROM sessions");
  });
}
const keyList =
  "SELECT k.id,k.user_id,u.name username,k.name,k.prefix,k.quota,k.used,k.expires,k.enabled,k.last_use FROM keys k JOIN users u ON u.id=k.user_id";
function criteria(q) {
  const clauses = [],
    args = [];
  for (const [field, col] of Object.entries({
    user: "username",
    key: "keyname",
    model: "model",
    status: "status",
    stream: "stream",
  })) {
    if (q[field] !== undefined && q[field] !== "") {
      clauses.push(col + "=?");
      args.push(String(q[field]));
    }
  }
  for (const [key, op] of [
    ["from", ">="],
    ["to", "<"],
  ])
    if (q[key]) {
      clauses.push("ts" + op + "?");
      args.push(integer(Number(q[key])));
    }
  return [clauses.length ? " WHERE " + clauses.join(" AND ") : "", args];
}
const logColumns =
  "id,ts,channel,username,key_id,keyname,model,actual,stream,status,ms,first_ms,input,output,cached,error";

export function management(client, handleInference, browserSignIn, dispatch) {
  const api = Router(),
    attempts = new Map();
  api.use((req, res, next) => {
    res.set("Cache-Control", "no-store");
    if (
      req.method !== "GET" &&
      (!req.is("application/json") ||
        (req.headers.origin &&
          new URL(req.headers.origin).host !== req.headers.host))
    )
      return res.sendStatus(403);
    next();
  });
  function startSession(res, now = Date.now()) {
    const token = randomBytes(32).toString("hex");
    run("INSERT INTO sessions VALUES(?,?)", hash(token), now + 12 * 3600000);
    res.cookie("console_sid", token, {
      httpOnly: true,
      sameSite: "strict",
      secure: process.env.COOKIE_SECURE === "true",
      path: "/admin",
      maxAge: 12 * 3600000,
    });
    res.json({ ok: true });
  }
  api.get("/setup", (req, res) =>
    res.json({ required: !setting("admin") }),
  );
  api.post("/setup", (req, res) => {
    initAdmin(req.body?.password, true);
    startSession(res);
  });
  api.post("/login", (req, res) => {
    const ip = req.socket.remoteAddress,
      now = Date.now(),
      recent = (attempts.get(ip) || []).filter((t) => now - t < 600000);
    if (recent.length >= 10) fail(429, "登录尝试过多，请稍后再试");
    const [salt, digest] = (setting("admin") || "").split(".");
    const pwd = req.body?.password;
    if (
      !digest ||
      typeof pwd !== "string" ||
      pwd.length > 1024 ||
      !timingSafeEqual(scryptSync(pwd, salt, 64), Buffer.from(digest, "hex"))
    ) {
      attempts.set(ip, [...recent, now]);
      fail(401, "登录失败，请检查密码或先初始化管理员");
    }
    attempts.delete(ip);
    startSession(res, now);
  });
  api.use((req, res, next) => {
    const token = req.headers.cookie?.match(
      /(?:^|;\s*)console_sid=([a-f0-9]{64})(?:;|$)/,
    )?.[1];
    if (
      !token ||
      !one(
        "SELECT 1 FROM sessions WHERE digest=? AND expires>?",
        hash(token),
        Date.now(),
      )
    )
      fail(401, "请先登录");
    req.sessionDigest = hash(token);
    next();
  });
  api.post("/logout", (req, res) => {
    run("DELETE FROM sessions WHERE digest=?", req.sessionDigest);
    res.clearCookie("console_sid", { path: "/admin" }).json({ ok: true });
  });
  api.get("/users", (req, res) =>
    res.json(all("SELECT * FROM users ORDER BY id DESC")),
  );
  api.post("/users", (req, res) => {
    const n = name(req.body.name);
    if (one("SELECT id FROM users WHERE name=?", n)) fail(409, "用户已存在");
    run("INSERT INTO users(name) VALUES(?)", n);
    res.json({ ok: true });
  });
  api.get("/keys", (req, res) =>
    res.json(all(keyList + " ORDER BY k.id DESC")),
  );
  function limits(b) {
    return [
      b.quota == null ? null : integer(b.quota),
      b.expires == null ? null : integer(b.expires),
    ];
  }
  api.post("/keys", (req, res) => {
    const b = req.body;
    if (!one("SELECT id FROM users WHERE id=?", integer(b.user_id)))
      fail(400, "请选择用户");
    const token = "sk-prx-" + randomBytes(32).toString("base64url");
    run(
      "INSERT INTO keys(user_id,name,prefix,digest,quota,expires) VALUES(?,?,?,?,?,?)",
      b.user_id,
      name(b.name),
      token.slice(0, 14),
      hash(token),
      ...limits(b),
    );
    res.json({ token });
  });
  api.put("/keys/:id", (req, res) => {
    const b = req.body;
    if (typeof b.enabled !== "boolean") fail(400, "需要启用状态");
    if (
      !run(
        "UPDATE keys SET quota=?,expires=?,enabled=? WHERE id=?",
        ...limits(b),
        Number(b.enabled),
        req.params.id,
      ).changes
    )
      fail(404, "密钥不存在");
    dispatch();
    res.json({ ok: true });
  });
  api.get("/channel", async (req, res) =>
    res.json({
      id: 1,
      name: setting("channel"),
      concurrency: channelConcurrency(),
      session: await client.getSession(),
      signIn: browserSignIn.status(req.sessionDigest),
      lastError: one(
        "SELECT ts,error FROM logs WHERE status IN ('failed','incomplete','interrupted') ORDER BY ts DESC LIMIT 1",
      ),
    }),
  );
  api.put("/channel", (req, res) => {
    const channelName = name(req.body.name);
    const concurrency = req.body.concurrency ?? channelConcurrency();
    if (
      !Number.isInteger(concurrency) ||
      concurrency < 1 ||
      concurrency > maxChannelConcurrency
    )
      fail(400, "渠道并发数须为 1–" + maxChannelConcurrency + " 的整数");
    transaction(() => {
      set("channel", channelName);
      set("concurrency", String(concurrency));
    });
    dispatch();
    res.json({ ok: true });
  });
  api.post("/channel/sign-in", (req, res) => {
    if (
      !browserSignIn.start(
        client,
        req.sessionDigest,
        req.body.reconsent === true,
      )
    )
      fail(409, "另一管理会话正在授权，请完成授权后再试。");
    res.status(202).json({ ok: true });
  });
  api.post("/channel/cancel-sign-in", (req, res) => {
    browserSignIn.cancel(client, req.sessionDigest);
    res.json({ ok: true });
  });
  api.post("/channel/sign-in/callback", (req, res) => {
    if (!browserSignIn.submitCallback(req.sessionDigest, req.body?.callbackUrl))
      fail(400, "回调链接无效或授权已结束，请核对完整链接或重新发起授权。");
    res.status(202).json({ ok: true });
  });
  api.post("/channel/disconnect", async (req, res) => {
    if (browserSignIn.busy) fail(409, "请先完成或取消当前授权。");
    try {
      await client.disconnect();
    } finally {
      browserSignIn.reset();
    }
    res.json({ ok: true });
  });
  api.get("/models", async (req, res) => res.json(await client.listModels()));
  api.post("/test", handleInference);
  api.get("/logs", (req, res) => {
    const [where, args] = criteria(req.query);
    const page = integer(Number(req.query.page || 1));
    res.json({
      total: one("SELECT count(*) n FROM logs" + where, ...args).n,
      rows: all(
        "SELECT " +
          logColumns +
          " FROM logs" +
          where +
          " ORDER BY ts DESC,id DESC LIMIT 50 OFFSET ?",
        ...args,
        Math.max(0, page - 1) * 50,
      ),
    });
  });
  api.get("/logs/:id", (req, res) => {
    const log = one(
      "SELECT " +
        logColumns +
        ",b.request,b.reply FROM logs l LEFT JOIN bodies b USING(id) WHERE l.id=?",
      req.params.id,
    );
    if (!log) fail(404, "记录不存在");
    res.json(log);
  });
  api.get("/stats", (req, res) => {
    const [where, args] = criteria(req.query);
    const sums =
      "COUNT(*) requests,SUM(status='completed') success,SUM(input) input,SUM(output) output";
    const group =
      { user: "username", key: "keyname", model: "model" }[req.query.group] ||
      "username";
    res.json({
      summary: one("SELECT " + sums + " FROM logs" + where, ...args),
      groups: all(
        "SELECT " +
          group +
          " label," +
          sums +
          " FROM logs" +
          where +
          " GROUP BY " +
          (group === "keyname" ? "key_id,keyname" : group) +
          " ORDER BY requests DESC",
        ...args,
      ),
    });
  });
  return api;
}
