import React, { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
const pages = ["用量总览", "用户与密钥", "请求日志", "渠道"];
const pageInfo = [
  { icon: "chart", desc: "请求量、成功率与 Token 消耗概览" },
  { icon: "key", desc: "管理用户并为其签发、限额 API Key" },
  { icon: "list", desc: "逐条查看请求状态、耗时与正文" },
  { icon: "plug", desc: "连接 ChatGPT 套餐、设置并发并测试模型" },
];
const iconPaths = {
  chart: "M3 3v18h18M7 15l4-4 3 3 5-6",
  key: "M2.6 17.4A2 2 0 0 0 2 18.8V21a1 1 0 0 0 1 1h3a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h1a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h.2a2 2 0 0 0 1.4-.6l.8-.8a6.5 6.5 0 1 0-4-4zM16.5 7.5h.01",
  list: "M8 6h13M8 12h13M8 18h13M3.5 6h.01M3.5 12h.01M3.5 18h.01",
  plug: "M9 2v6M15 2v6M6 8h12v4a6 6 0 0 1-12 0V8zM12 18v4",
  refresh: "M21 12a9 9 0 1 1-2.6-6.4M21 3v6h-6",
  logout: "M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9",
  close: "M18 6 6 18M6 6l12 12",
  activity: "M22 12h-4l-3 9L9 3l-3 9H2",
  check: "M20 6 9 17l-5-5",
  arrowIn: "M12 3v12M7 10l5 5 5-5M5 21h14",
  arrowOut: "M12 21V9M7 14l5-5 5 5M5 3h14",
};
function Icon({ name, size = 18 }) {
  return (
    <svg
      className="icon"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={iconPaths[name]} />
    </svg>
  );
}
const statuses = {
  completed: "成功",
  failed: "失败",
  incomplete: "回复不完整",
  interrupted: "传输中断",
  disconnected: "客户端断开",
  rejected: "本地拒绝",
  running: "进行中",
};
const time = (t) =>
  t ? new Date(t).toLocaleString("sv-SE", { timeZone: "Asia/Shanghai" }) : "—";
const today = () => time(Date.now()).slice(0, 10);
const stamp = (s) => (s ? Date.parse(s + "+08:00") : null);
const fmt = (n) => (n == null ? "—" : n.toLocaleString("en-US"));
const pretty = (s) => {
  try {
    return JSON.stringify(JSON.parse(s), null, 2);
  } catch {
    return s || "—";
  }
};
async function api(path, method = "GET", body) {
  const r = await fetch("/admin/api/" + path, {
    method,
    headers: body ? { "Content-Type": "application/json" } : {},
    body: body && JSON.stringify(body),
  });
  const data = await r.json();
  if (!r.ok) {
    if (r.status === 401 && path !== "login")
      window.dispatchEvent(new Event("login-required"));
    throw Object.assign(Error(data.error?.message || "请求失败"), {
      code: data.error?.code,
    });
  }
  return data;
}
function Field({ title, ...p }) {
  return (
    <label>
      {title}
      <input {...p} />
    </label>
  );
}
function Table({ cols, rows, render, compact = false }) {
  return (
    <div className={compact ? "scroll responsive-table" : "scroll"}>
      <table>
        <thead>
          <tr>
            {cols.map((c) => (
              <th key={c}>{c}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={r.id ?? i}>
              {render(r).map((v, j) => (
                <td key={j} data-label={cols[j]}>
                  {v}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      {!rows.length && <div className="empty">暂无记录</div>}
    </div>
  );
}
function Modal({ title, close, children }) {
  const dialog = useRef(null);
  useEffect(() => {
    dialog.current.showModal();
  }, []);
  return (
    <dialog
      ref={dialog}
      className="panel"
      aria-label={title}
      onCancel={close}
      onClick={(event) => {
        if (event.target === event.currentTarget) close();
      }}
    >
      <div className="dialog-head">
        <h2>{title}</h2>
        <button
          className="icon-button"
          onClick={close}
          aria-label="关闭"
          title="关闭"
        >
          <Icon name="close" />
        </button>
      </div>
      <div className="dialog-body">{children}</div>
    </dialog>
  );
}
function Badge({ tone = "neutral", children }) {
  return <span className={"badge badge-" + tone}>{children}</span>;
}
function RequestStatus({ status }) {
  const tone = {
    completed: "success",
    failed: "danger",
    rejected: "warning",
    incomplete: "warning",
    interrupted: "warning",
    running: "info",
  }[status];
  return <Badge tone={tone}>{statuses[status] || status}</Badge>;
}
function KeyStatus({ record }) {
  if (!record.enabled) return <Badge>停用</Badge>;
  if (record.expires && record.expires <= Date.now())
    return <Badge tone="warning">到期</Badge>;
  if (record.quota !== null && record.used >= record.quota)
    return <Badge tone="warning">额度用完</Badge>;
  return <Badge tone="success">启用</Badge>;
}
function NewToken({ token, close }) {
  const [copied, setCopied] = useState(false);
  return (
    <Modal title="新密钥 · 仅显示一次" close={close}>
      <pre>{token}</pre>
      {navigator.clipboard && (
        <button
          onClick={async () => {
            try {
              await navigator.clipboard.writeText(token);
              setCopied(true);
            } catch {
              setCopied(false);
            }
          }}
        >
          {copied ? "已复制" : "复制密钥"}
        </button>
      )}
    </Modal>
  );
}
function Form({ submit, children, act, label = "保存", disabled = false }) {
  const [submitting, setSubmitting] = useState(false);
  return (
    <form
      aria-busy={submitting}
      onSubmit={async (e) => {
        e.preventDefault();
        if (submitting || disabled) return;
        const form = e.currentTarget;
        setSubmitting(true);
        try {
          await act(() => submit(Object.fromEntries(new FormData(form)), form));
        } finally {
          setSubmitting(false);
        }
      }}
    >
      {children}
      <button disabled={disabled || submitting}>
        {submitting ? "处理中…" : label}
      </button>
    </form>
  );
}
function ChatGPTConnection({ data, act, update }) {
  const popup = useRef(null);
  const openedUrl = useRef(null);
  const [starting, setStarting] = useState(false);
  const { session, signIn } = data;
  const pending = starting || signIn.status === "pending";
  const busy = pending || signIn.status === "busy";
  const connected = session.status === "connected";

  useEffect(() => {
    if (signIn.status !== "pending" && signIn.status !== "busy") return;
    const timer = setTimeout(() => act(update), 1000);
    return () => clearTimeout(timer);
  }, [data]);

  useEffect(() => {
    if (
      !signIn.url ||
      signIn.url === openedUrl.current ||
      !popup.current ||
      popup.current.closed
    )
      return;
    openedUrl.current = signIn.url;
    popup.current.location = signIn.url;
  }, [signIn.url]);

  function connect() {
    popup.current = window.open("about:blank", "_blank");
    if (popup.current) {
      popup.current.opener = null;
      popup.current.document.title = "正在打开 ChatGPT 授权";
      popup.current.document.body.textContent = "正在打开 ChatGPT 授权…";
    }
    openedUrl.current = null;
    setStarting(true);
    act(async () => {
      try {
        await api("channel/sign-in", "POST", {
          reconsent: connected || session.status === "reauth_required",
        });
        await update();
      } catch (error) {
        popup.current?.close();
        throw error;
      } finally {
        setStarting(false);
      }
    });
  }

  async function cancel() {
    popup.current?.close();
    await api("channel/cancel-sign-in", "POST", {});
    await update();
  }

  async function disconnect() {
    if (!window.confirm("断开后，此渠道将暂停模型调用。确定断开 ChatGPT？"))
      return;
    try {
      await api("channel/disconnect", "POST", {});
    } finally {
      await update();
    }
  }

  const label = busy
    ? "等待授权"
    : session.sharing
      ? "已启用套餐调用"
      : connected
        ? "套餐调用未启用"
        : session.status === "reauth_required"
          ? "需要重新授权"
          : "未连接";
  return (
    <section className="chatgpt-connection">
      <div className="connection-heading">
        <div>
          <h2>ChatGPT 套餐连接</h2>
          <p>
            {session.identity?.email ||
              "授权后，此渠道可使用你的 ChatGPT 套餐调用模型。"}
          </p>
        </div>
        <span
          className={
            session.sharing && !busy
              ? "connection-status enabled"
              : "connection-status"
          }
          role="status"
        >
          {label}
        </span>
      </div>
      {signIn.status === "pending" && (
        <p className="connection-note">
          在新标签页中完成 ChatGPT 授权。如果跳转到 127.0.0.1 后显示无法连接，
          请复制地址栏中的完整链接，回到这里提交。
        </p>
      )}
      {signIn.status === "busy" && (
        <p className="connection-note">另一管理会话正在授权。</p>
      )}
      {signIn.status === "failed" && (
        <p className="alert" role="alert">
          ChatGPT 授权未完成（{signIn.error}）。请重试。
        </p>
      )}
      <div className="connection-actions">
        {!busy && (
          <button className="chatgpt-sign-in" onClick={connect}>
            <img src="/chatgpt-button.svg" alt="" width="21" height="21" />
            {session.sharing
              ? "重新授权"
              : connected
                ? "启用套餐调用"
                : "Continue with ChatGPT"}
          </button>
        )}
        {signIn.url && (
          <a
            className="connection-link"
            href={signIn.url}
            target="_blank"
            rel="noopener noreferrer"
          >
            打开 ChatGPT 授权页 ↗
          </a>
        )}
        {signIn.status === "pending" && (
          <button className="link" onClick={() => act(cancel)}>
            取消授权
          </button>
        )}
        {session.sharing && (
          <a
            className="connection-link"
            href="https://chatgpt.com/settings/usage"
            target="_blank"
            rel="noopener noreferrer"
          >
            管理 ChatGPT 用量 ↗
          </a>
        )}
        {connected && !busy && (
          <button className="link" onClick={() => act(disconnect)}>
            断开连接
          </button>
        )}
      </div>
      {signIn.url && (
        <details>
          <summary>手动提交授权回调</summary>
          <Form
            act={act}
            label="提交授权回调"
            submit={async ({ callbackUrl }, form) => {
              await api("channel/sign-in/callback", "POST", { callbackUrl });
              form.reset();
              await update();
            }}
          >
            <Field
              title="完整回调链接"
              name="callbackUrl"
              type="password"
              autoComplete="off"
              required
              maxLength={16384}
              spellCheck={false}
            />
          </Form>
        </details>
      )}
    </section>
  );
}
function Workspace({ page, act }) {
  const [revision, refresh] = useState(0),
    [data, setData] = useState(null),
    [filters, F] = useState({}),
    [num, N] = useState(1),
    [detail, D] = useState(null),
    [edit, E] = useState(null),
    [token, T] = useState(""),
    [models, M] = useState([]),
    [test, R] = useState("");
  const reload = () => refresh((n) => n + 1);
  const updateChannel = async () => {
    const channel = await api("channel");
    if (!channel.session.sharing || channel.signIn.status === "pending") {
      M([]);
      R("");
    }
    setData(channel);
  };
  const qs = new URLSearchParams(filters);
  qs.set("page", num);
  useEffect(() => {
    let active = true;
    act(async () => {
      let value;
      if (page === 0) {
        if (!qs.has("from") && !qs.has("to"))
          qs.set("from", stamp(today() + "T00:00"));
        value = await api("stats?" + qs);
      }
      if (page === 1) value = await Promise.all([api("users"), api("keys")]);
      if (page === 2) value = await api("logs?" + qs);
      if (page === 3) value = await api("channel");
      if (active) setData(value);
    });
    return () => {
      active = false;
    };
  }, [page, revision, filters, num]);
  const bounds = (f) => ({
    quota: f.quota === "" ? null : Number(f.quota),
    expires: stamp(f.expires),
  });
  const limitFields = (k) => (
    <>
      <Field
        title="累计 Token 额度（空为不限）"
        name="quota"
        type="number"
        min="0"
        step="1"
        defaultValue={k?.quota ?? ""}
      />
      <Field
        title="到期时间（北京时间）"
        name="expires"
        type="datetime-local"
        step="1"
        defaultValue={k?.expires ? time(k.expires).replace(" ", "T") : ""}
      />
    </>
  );
  const statsFilter = (
    <Form
      act={act}
      label="查询"
      submit={(f) => {
        const q = { ...f };
        if (f.from) q.from = stamp(f.from + "T00:00");
        if (f.to) q.to = stamp(f.to + "T00:00") + 86400000;
        F(q);
        N(1);
      }}
    >
      <Field
        title="开始日期"
        type="date"
        name="from"
        defaultValue={page === 0 ? today() : ""}
      />
      <Field title="结束日期" type="date" name="to" />
      {page === 0 ? (
        <label>
          分组
          <select name="group">
            <option value="user">用户</option>
            <option value="key">令牌</option>
            <option value="model">模型</option>
          </select>
        </label>
      ) : (
        <>
          <Field title="用户" name="user" />
          <Field title="令牌名称" name="key" />
          <Field title="模型" name="model" />
          <label>
            状态
            <select name="status">
              <option value="">全部</option>
              {Object.entries(statuses).map(([k, v]) => (
                <option key={k} value={k}>
                  {v}
                </option>
              ))}
            </select>
          </label>
          <label>
            模式
            <select name="stream">
              <option value="">全部</option>
              <option value="1">流式</option>
              <option value="0">非流</option>
            </select>
          </label>
        </>
      )}
    </Form>
  );
  return (
    <>
      <div className="page-head">
        <div>
          <h1>{pages[page]}</h1>
          <p className="page-desc">{pageInfo[page].desc}</p>
        </div>
        <button className="button-secondary" onClick={reload}>
          <Icon name="refresh" size={16} />
          刷新
        </button>
      </div>
      {(page === 0 || page === 2) && (
        <section
          className="filter-panel"
          aria-label={page === 0 ? "统计筛选" : "日志筛选"}
        >
          {statsFilter}
        </section>
      )}
      {page === 0 && data && (
        <>
          <div className="metrics">
            {[
              ["请求数", fmt(data.summary.requests), "activity", "blue"],
              [
                "成功率",
                data.summary.requests
                  ? Math.round(
                      (100 * data.summary.success) / data.summary.requests,
                    ) + "%"
                  : "—",
                "check",
                "green",
              ],
              ["输入 Token", fmt(data.summary.input), "arrowIn", "violet"],
              ["输出 Token", fmt(data.summary.output), "arrowOut", "amber"],
            ].map(([k, v, icon, tone]) => (
              <article key={k} className={"metric metric-" + tone}>
                <span className="metric-icon">
                  <Icon name={icon} size={18} />
                </span>
                <small>{k}</small>
                <b>{v}</b>
              </article>
            ))}
          </div>
          <section className="table-panel">
            <h2>分组用量</h2>
            <Table
              cols={["分组", "请求", "成功", "输入", "输出"]}
              rows={data.groups}
              render={(r) => [
                r.label,
                r.requests,
                r.success,
                fmt(r.input),
                fmt(r.output),
              ]}
            />
          </section>
        </>
      )}
      {page === 1 && data && (
        <>
          <div className="key-forms">
            <section>
              <h2>添加用户</h2>
              <Form
                act={act}
                label="添加"
                submit={async (f, el) => {
                  await api("users", "POST", f);
                  el.reset();
                  reload();
                }}
              >
                <Field title="用户名称" name="name" required maxLength="120" />
              </Form>
            </section>
            <section>
              <h2>生成 API Key</h2>
              <Form
                act={act}
                label="生成密钥"
                disabled={!data[0].length}
                submit={async (f, el) => {
                  const r = await api("keys", "POST", {
                    name: f.name,
                    user_id: Number(f.user_id),
                    ...bounds(f),
                  });
                  T(r.token);
                  el.reset();
                  reload();
                }}
              >
                <label>
                  归属用户
                  <select name="user_id" required>
                    {!data[0].length && <option value="">请先添加用户</option>}
                    {data[0].map((u) => (
                      <option key={u.id} value={u.id}>
                        {u.name}
                      </option>
                    ))}
                  </select>
                </label>
                <Field title="令牌名称" required name="name" />
                {limitFields()}
              </Form>
            </section>
          </div>
          <section className="table-panel">
            <h2>
              API Key <small>{data[1].length} 把</small>
            </h2>
            <Table
              compact
              cols={[
                "用户",
                "令牌",
                "前缀",
                "已用 / 额度",
                "剩余",
                "到期",
                "最近使用",
                "状态",
                "操作",
              ]}
              rows={data[1]}
              render={(k) => [
                k.username,
                <strong>{k.name}</strong>,
                <code className="key-prefix">{k.prefix}…</code>,
                fmt(k.used) +
                  " / " +
                  (k.quota === null ? "不限" : fmt(k.quota)),
                k.quota === null ? "不限" : fmt(Math.max(0, k.quota - k.used)),
                k.expires ? time(k.expires) : "不限",
                time(k.last_use),
                <KeyStatus record={k} />,
                <button className="link" onClick={() => E(k)}>
                  编辑
                </button>,
              ]}
            />
          </section>
        </>
      )}
      {token && <NewToken token={token} close={() => T("")} />}
      {edit && (
        <Modal title={"编辑令牌 · " + edit.name} close={() => E(null)}>
          <Form
            act={act}
            submit={async (f) => {
              await api("keys/" + edit.id, "PUT", {
                ...bounds(f),
                enabled: f.enabled === "1",
              });
              E(null);
              reload();
            }}
          >
            {limitFields(edit)}
            <label>
              状态
              <select name="enabled" defaultValue={edit.enabled}>
                <option value="1">启用</option>
                <option value="0">停用</option>
              </select>
            </label>
          </Form>
        </Modal>
      )}
      {page === 2 && data && (
        <section className="table-panel log-panel">
          <Table
            compact
            cols={[
              "时间（北京）",
              "状态",
              "渠道",
              "用户",
              "令牌",
              "模型",
              "流",
              "Token 入 / 出",
              "耗时",
              "详情",
            ]}
            rows={data.rows}
            render={(r) => [
              <time dateTime={new Date(r.ts).toISOString()}>{time(r.ts)}</time>,
              <>
                <RequestStatus status={r.status} />
                {r.status === "rejected" && r.error && (
                  <small className="request-rejection" title={r.error}>
                    {r.error}
                  </small>
                )}
              </>,
              r.channel,
              r.username,
              r.keyname,
              <span className="model-name">{r.model || "—"}</span>,
              <>
                {r.stream ? "流式" : "非流"}
                <br />
                <small>
                  {r.output != null && r.ms > 0
                    ? Math.round((r.output * 1000) / r.ms) + " t/s"
                    : "—"}
                </small>
              </>,
              fmt(r.input) + " / " + fmt(r.output),
              r.ms == null ? "—" : (r.ms / 1000).toFixed(1) + " s",
              <button
                className="link"
                onClick={() => act(async () => D(await api("logs/" + r.id)))}
              >
                查看
              </button>,
            ]}
          />
          <div className="foot pager">
            <small>
              共 {data.total} 条 · 第 {num} 页
            </small>
            <div>
              <button
                className="button-secondary"
                disabled={num <= 1}
                onClick={() => N(num - 1)}
              >
                上一页
              </button>{" "}
              <button
                className="button-secondary"
                disabled={num * 50 >= data.total}
                onClick={() => N(num + 1)}
              >
                下一页
              </button>
            </div>
          </div>
        </section>
      )}
      {detail && (
        <Modal title="请求详情" close={() => D(null)}>
          <div className="detail-id">
            <RequestStatus status={detail.status} />
            <code>{detail.id}</code>
          </div>
          <dl className="detail-stats">
            <div>
              <dt>时间（北京）</dt>
              <dd>{time(detail.ts)}</dd>
            </div>
            <div>
              <dt>实际模型</dt>
              <dd>{detail.actual || "—"}</dd>
            </div>
            <div>
              <dt>首个文本增量</dt>
              <dd>
                {detail.first_ms == null ? "—" : fmt(detail.first_ms) + " ms"}
              </dd>
            </div>
            <div>
              <dt>总耗时</dt>
              <dd>{detail.ms == null ? "—" : fmt(detail.ms) + " ms"}</dd>
            </div>
            <div>
              <dt>输入 / 缓存 / 输出</dt>
              <dd>
                {fmt(detail.input)} / {fmt(detail.cached)} /{" "}
                {fmt(detail.output)}
              </dd>
            </div>
          </dl>
          {detail.input === null && <p>用量未知</p>}
          {detail.error && <p className="alert">{detail.error}</p>}
          <div className="detail-payloads">
            <div>
              <h3>请求正文</h3>
              <pre>
                {detail.request ? pretty(detail.request) : "正文已清理"}
              </pre>
            </div>
            <div>
              <h3>回复</h3>
              <pre>
                {detail.reply
                  ? pretty(detail.reply)
                  : detail.request
                    ? "暂无回复"
                    : "正文已清理"}
              </pre>
            </div>
          </div>
        </Modal>
      )}
      {page === 3 && data && (
        <>
          <div className="channel-grid">
            <ChatGPTConnection data={data} act={act} update={updateChannel} />
            <section>
              <h2>渠道设置</h2>
              {data.lastError && (
                <p className="alert">
                  最近错误　{time(data.lastError.ts)}　{data.lastError.error}
                </p>
              )}
              <Form
                act={act}
                submit={async (f) => {
                  await api("channel", "PUT", {
                    name: f.name,
                    concurrency: Number(f.concurrency),
                  });
                  reload();
                }}
              >
                <Field
                  title="渠道名称"
                  name="name"
                  required
                  defaultValue={data.name}
                />
                <Field
                  title="渠道并发上限（所有密钥共享）"
                  name="concurrency"
                  type="number"
                  min="1"
                  max="16"
                  step="1"
                  required
                  defaultValue={data.concurrency}
                />
              </Form>
              <p>
                <small>
                  超出并发上限的请求会排队。设置了 Token 限额的密钥逐笔处理。
                </small>
              </p>
            </section>
          </div>
          <section>
            <div className="section-head">
              <h2>模型测试</h2>
              <button
                className="button-secondary"
                disabled={
                  !data.session.sharing || data.signIn.status === "pending"
                }
                onClick={() => act(async () => M(await api("models")))}
              >
                读取可用模型
              </button>
            </div>
            {models.length > 0 && (
              <div className="model-options">
                {models.map((m) => (
                  <Badge key={m.slug}>{m.slug}</Badge>
                ))}
              </div>
            )}
            <Form
              act={act}
              label="发送测试"
              disabled={
                !data.session.sharing || data.signIn.status === "pending"
              }
              submit={async (f) => {
                const value = await api("test", "POST", f);
                R(JSON.stringify(value, null, 2));
                reload();
              }}
            >
              <Field title="模型 ID" name="model" required list="models" />
              <datalist id="models">
                {models.map((m) => (
                  <option key={m.slug}>{m.slug}</option>
                ))}
              </datalist>
              <Field
                title="测试内容"
                name="input"
                required
                defaultValue="Reply with OK."
              />
            </Form>
            {test && <pre>{test}</pre>}
          </section>
        </>
      )}
    </>
  );
}
function App() {
  const [logged, L] = useState(false),
    [ready, Y] = useState(false),
    [setup, setSetup] = useState(null),
    [page, P] = useState(0),
    [err, X] = useState("");
  async function act(fn) {
    try {
      X("");
      await fn();
    } catch (e) {
      X(e.message);
    }
  }
  useEffect(() => {
    const expired = () => L(false);
    window.addEventListener("login-required", expired);
    api("setup")
      .then(({ required }) => {
        setSetup(required);
        if (!required) return api("users").then(() => L(true)).catch(() => {});
      })
      .catch((error) => X(error.message))
      .finally(() => Y(true));
    return () => window.removeEventListener("login-required", expired);
  }, []);
  if (!ready) return null;
  if (!logged)
    return (
      <div className="login-page">
        <div className="login">
          <div className="brand">
            <span className="brand-mark" aria-hidden="true">
              R
            </span>
            <div>
              <strong>Responses</strong>
              <small>管理控制台</small>
            </div>
          </div>
          <h1>{setup ? "首次初始化" : "管理控制台"}</h1>
          {setup !== null && (
            <p className="login-desc">
              {setup ? "请设置管理员密码，至少 12 个字符。" : "请输入管理密码以继续。"}
            </p>
          )}
          {err && <p className="alert">{err}</p>}
          {setup === null ? (
            <button onClick={() => window.location.reload()}>重新加载</button>
          ) : (
            <Form
              key={String(setup)}
              act={act}
              label={setup ? "初始化并登录" : "登录"}
              submit={async (f) => {
                if (setup && f.password !== f.confirmPassword)
                  throw Error("两次输入的密码不一致");
                try {
                  await api(setup ? "setup" : "login", "POST", { password: f.password });
                } catch (error) {
                  if (error.code === "admin_already_initialized") setSetup(false);
                  throw error;
                }
                setSetup(false);
                L(true);
              }}
            >
              <Field
                title="管理密码"
                type="password"
                name="password"
                required
                minLength={setup ? 12 : undefined}
                maxLength={1024}
                autoComplete={setup ? "new-password" : "current-password"}
              />
              {setup && (
                <Field
                  title="确认管理员密码"
                  type="password"
                  name="confirmPassword"
                  required
                  maxLength={1024}
                  autoComplete="new-password"
                />
              )}
            </Form>
          )}
        </div>
      </div>
    );
  return (
    <div className="app-shell">
      <aside className="sidebar">
        <div className="brand">
          <span className="brand-mark" aria-hidden="true">
            R
          </span>
          <div>
            <strong>Responses</strong>
            <small>管理控制台</small>
          </div>
        </div>
        <nav aria-label="管理导航">
          {pages.map((p, i) => (
            <button
              className={i === page ? "active" : ""}
              aria-current={i === page ? "page" : undefined}
              key={p}
              onClick={() => {
                P(i);
                X("");
                window.scrollTo(0, 0);
              }}
            >
              <Icon name={pageInfo[i].icon} />
              <span>{p}</span>
            </button>
          ))}
        </nav>
        <button
          className="logout"
          onClick={() =>
            act(async () => {
              await api("logout", "POST", {});
              L(false);
            })
          }
        >
          <Icon name="logout" size={16} />
          <span>退出登录</span>
        </button>
      </aside>
      <main>
        {err && (
          <p className="alert" role="alert">
            {err}
          </p>
        )}
        <Workspace key={page} page={page} act={act} />
      </main>
    </div>
  );
}
createRoot(document.getElementById("root")).render(<App />);
