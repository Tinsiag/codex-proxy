import { randomBytes, createCipheriv, createDecipheriv } from "node:crypto";
import {
  readFileSync,
  writeFileSync,
  mkdirSync,
  mkdtempSync,
  linkSync,
  rmSync,
} from "node:fs";
import { resolve, join } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { createChatGPT } from "./kit/index.js";
import { ConnectionStore } from "./kit/storage.js";

export const dataDir = resolve(process.env.DATA_DIR || "data");
export const keyPath = resolve(process.env.SECRET_FILE || "secrets/master.key");
export function ensureMasterKey() {
  try {
    readFileSync(keyPath);
    return;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }

  try {
    readFileSync(join(dataDir, "oauth", "chatgpt-auth.json"));
    throw Error("已有授权数据，请恢复原加密密钥");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }

  const directory = resolve(keyPath, "..");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const temporary = mkdtempSync(join(directory, ".master-key-"));
  try {
    const file = join(temporary, "key");
    writeFileSync(file, randomBytes(32), { mode: 0o600 });
    linkSync(file, keyPath);
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}
export function vault(dir, key, options = {}) {
  if (key.length !== 32) throw Error("加密密钥必须为 32 字节");
  const encryption = {
    id: "proxy-aes256-gcm",
    isAvailable: () => true,
    encrypt(text) {
      const iv = randomBytes(12),
        cipher = createCipheriv("aes-256-gcm", key, iv);
      const body = Buffer.concat([cipher.update(text, "utf8"), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), body]);
    },
    decrypt(bytes) {
      const b = Buffer.from(bytes),
        d = createDecipheriv("aes-256-gcm", key, b.subarray(0, 12));
      d.setAuthTag(b.subarray(12, 28));
      return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString();
    },
  };
  const store = new ConnectionStore(dir, encryption);
  const client = createChatGPT({
    appName: "Personal Responses Console",
    appId: "personal.responses.console",
    storageDir: dir,
    redirectPort: 0,
    sendHostId: true,
    credentialEncryption: encryption,
    ...options,
  });
  return { store, client };
}
export function serverVault(options) {
  return vault(join(dataDir, "oauth"), readFileSync(keyPath), options);
}

export function createBrowserSignIn() {
  let callback;
  let acceptCallback;
  let attempt;

  return {
    options: {
      redirectPort: Number(
        process.env.OAUTH_CALLBACK_PORT || process.env.PORT || 8080,
      ),
      mountCallback(handler, accept) {
        callback = handler;
        acceptCallback = accept;
        return () => {
          if (callback !== handler) return;
          callback = undefined;
          acceptCallback = undefined;
        };
      },
      openBrowser(url) {
        if (attempt?.status !== "pending") throw Error("No pending sign-in");
        attempt.url = url;
      },
    },
    callback(req, res) {
      if (callback) callback(req, res);
      else res.status(404).send("没有待处理的 ChatGPT 授权，请返回管理后台。");
    },
    submitCallback(owner, value) {
      if (attempt?.status !== "pending" || attempt.owner !== owner)
        return false;
      if (typeof value !== "string" || value.length > 16384) return false;
      let url;
      try {
        url = new URL(value);
      } catch {
        return false;
      }
      return acceptCallback?.(url) === true;
    },
    status(owner) {
      if (attempt && attempt.owner === owner) {
        const { status, url, error } = attempt;
        return { status, url, error };
      }
      return { status: attempt?.status === "pending" ? "busy" : "idle" };
    },
    start(client, owner, reconsent) {
      if (attempt?.status === "pending") return attempt.owner === owner;
      const current = { owner, status: "pending" };
      attempt = current;
      client
        .signIn({ reconsent })
        .then(
          (session) => {
            current.status = session.sharing
              ? "completed"
              : "sharing_not_enabled";
          },
          (error) => {
            current.status =
              error.code === "cancelled" ? "cancelled" : "failed";
            if (current.status === "failed")
              current.error = error.code || "sign_in_failed";
          },
        )
        .finally(() => {
          delete current.url;
        });
      return true;
    },
    cancel(client, owner) {
      if (attempt?.status === "pending" && attempt.owner === owner)
        client.cancelSignIn();
    },
    get busy() {
      return attempt?.status === "pending";
    },
    reset() {
      attempt = undefined;
    },
  };
}
async function cli() {
  const cmd = process.argv[2];
  if (cmd === "init-secret") {
    mkdirSync(resolve(keyPath, ".."), { recursive: true, mode: 0o700 });
    writeFileSync(keyPath, randomBytes(32), { flag: "wx", mode: 0o600 });
    return;
  }
  if (cmd === "login") {
    if (process.stdout.isTTY)
      throw Error(
        "请将 login 输出通过 SSH 管道传给 import，避免在屏幕显示凭据。",
      );
    const dir = mkdtempSync(join(tmpdir(), "siwc-"));
    try {
      const { client, store } = vault(dir, randomBytes(32));
      const state = await client.signIn();
      if (!state.sharing) throw Error("当前账号未授权套餐额度调用");
      const record = await store.withLock(() => store.read());
      console.log(Buffer.from(JSON.stringify(record)).toString("base64"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  } else if (cmd === "import") {
    let raw = "";
    for await (const part of process.stdin) {
      raw += part;
      if (raw.length > 2e6) throw Error("凭据包过大");
    }
    const saved = JSON.parse(Buffer.from(raw.trim(), "base64").toString());
    const profile = saved.profiles?.find((p) => p.id === saved.activeProfileId);
    if (
      saved.version !== 2 ||
      saved.profiles.length !== 1 ||
      !profile?.credentials?.accessToken ||
      !profile.scopes?.includes("chatgpt.tokens.use.direct")
    )
      throw Error("无效的授权包");
    const { store } = serverVault();
    await store.withLock(async () => {
      await store.getHostId();
      await store.write(saved);
    });
    console.log("授权已导入");
  } else throw Error("命令为 init-secret、login 或 import");
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
)
  cli().catch((e) => {
    console.error(e.message);
    process.exitCode = 1;
  });
