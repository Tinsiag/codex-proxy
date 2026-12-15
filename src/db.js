import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { dataDir } from "./auth.js";
mkdirSync(dataDir, { recursive: true, mode: 0o700 });
export const db = new DatabaseSync(join(dataDir, "console.sqlite"));
db.exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000; PRAGMA secure_delete=ON;
CREATE TABLE IF NOT EXISTS settings(k TEXT PRIMARY KEY,v TEXT NOT NULL);
INSERT OR IGNORE INTO settings VALUES('channel','ChatGPT');
CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY,name TEXT NOT NULL UNIQUE);
CREATE TABLE IF NOT EXISTS keys(id INTEGER PRIMARY KEY,user_id INTEGER NOT NULL REFERENCES users,name TEXT NOT NULL,prefix TEXT NOT NULL, digest TEXT UNIQUE NOT NULL, quota INTEGER,used INTEGER NOT NULL DEFAULT 0,expires INTEGER,enabled INTEGER NOT NULL DEFAULT 1,last_use INTEGER);
CREATE TABLE IF NOT EXISTS logs(id TEXT PRIMARY KEY,ts INTEGER,channel TEXT,username TEXT,key_id INTEGER,keyname TEXT,model TEXT,actual TEXT,stream INTEGER,status TEXT,ms INTEGER,first_ms INTEGER,input INTEGER,output INTEGER,cached INTEGER,error TEXT);
CREATE INDEX IF NOT EXISTS logs_time ON logs(ts DESC);
CREATE TABLE IF NOT EXISTS bodies(id TEXT PRIMARY KEY REFERENCES logs,request TEXT,reply TEXT);
CREATE TABLE IF NOT EXISTS sessions(digest TEXT PRIMARY KEY,expires INTEGER);
`);
export const one = (q, ...args) => db.prepare(q).get(...args);
export const all = (q, ...args) => db.prepare(q).all(...args);
export const run = (q, ...args) => db.prepare(q).run(...args);
export const setting = (k) => one("SELECT v FROM settings WHERE k=?", k)?.v;
export const set = (k, v) =>
  run("INSERT OR REPLACE INTO settings VALUES(?,?)", k, v);
export const maxChannelConcurrency = 16;
export const channelConcurrency = () => Number(setting("concurrency") ?? 4);
export function transaction(fn) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}
export function cleanup() {
  run(
    "DELETE FROM bodies WHERE id IN (SELECT id FROM logs WHERE ts<?)",
    Date.now() - 30 * 86400000,
  );
  run("DELETE FROM sessions WHERE expires<=?", Date.now());
}
export function finish(id, outcome) {
  transaction(() => {
    const log = one(
      "SELECT * FROM logs WHERE id=? AND status=?",
      id,
      "running",
    );
    if (!log) return;
    const { response, status, error, first, partial, upstreamError } = outcome;
    const usage = response?.usage;
    const valid = [usage?.input_tokens, usage?.output_tokens].every(
      (n) => Number.isSafeInteger(n) && n >= 0,
    );
    const input = valid ? usage.input_tokens : null,
      output = valid ? usage.output_tokens : null;
    const cached = valid
      ? Math.max(
          0,
          Math.min(input, usage.input_tokens_details?.cached_tokens || 0),
        )
      : null;
    const actual = response?.model || log.model;
    run(
      "UPDATE logs SET status=?,actual=?,ms=?,first_ms=?,input=?,output=?,cached=?,error=? WHERE id=?",
      status,
      actual,
      Date.now() - log.ts,
      first ?? null,
      input,
      output,
      cached,
      error || null,
      id,
    );
    if (valid && log.key_id)
      run("UPDATE keys SET used=used+? WHERE id=?", input + output, log.key_id);
    run(
      "UPDATE bodies SET reply=? WHERE id=?",
      JSON.stringify(response ?? {
        partial: partial || "",
        ...(upstreamError ? { upstream_error: upstreamError } : {}),
      }),
      id,
    );
  });
}
