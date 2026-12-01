import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { exportJWK, generateKeyPair, SignJWT } from "jose";

test("Admin browser login validates OAuth callback and keeps tokens on the server", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "responses-oauth-test-"));
  process.env.DATA_DIR = dir;
  const { vault, createBrowserSignIn } = await import("../dist/auth.js");
  const { initAdmin } = await import("../dist/admin.js");
  const { db } = await import("../dist/db.js");
  const { createApp } = await import("../dist/server.js");
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const port = server.address().port;
  const base = "http://127.0.0.1:" + port;
  const oauth = createBrowserSignIn();
  const folder = join(dir, "oauth");
  const { client } = vault(folder, randomBytes(32), {
    ...oauth.options,
    redirectPort: port,
  });
  initAdmin("oauth-test-password");
  server.on("request", createApp(client, undefined, oauth));

  const realFetch = fetch;
  const issuer = "https://auth.openai.com";
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const jwk = {
    ...(await exportJWK(publicKey)),
    kid: "oauth-test",
    use: "sig",
  };
  let authorization;
  let exchanges = 0;
  t.mock.method(globalThis, "fetch", async (url, options) => {
    const address = String(url);
    if (address.startsWith(base + "/")) return realFetch(url, options);
    if (address === issuer + "/.well-known/openid-configuration") {
      return Response.json({
        issuer,
        authorization_endpoint: issuer + "/authorize",
        token_endpoint: issuer + "/oauth/token",
        jwks_uri: issuer + "/jwks",
        revocation_endpoint: issuer + "/revoke",
      });
    }
    if (address === issuer + "/jwks") return Response.json({ keys: [jwk] });
    if (address === issuer + "/revoke")
      return new Response(null, { status: 200 });
    assert.equal(address, issuer + "/oauth/token");
    exchanges++;
    const request = options.body;
    assert.equal(request.get("code"), "test-code");
    assert.equal(request.get("redirect_uri"), base + "/auth/callback");
    assert.equal(
      createHash("sha256")
        .update(request.get("code_verifier"))
        .digest("base64url"),
      authorization.searchParams.get("code_challenge"),
    );
    const id = await new SignJWT({
      nonce: authorization.searchParams.get("nonce"),
      email: "person@example.com",
    })
      .setProtectedHeader({ alg: "RS256", kid: "oauth-test" })
      .setIssuer(issuer)
      .setSubject("test-subject")
      .setAudience("local-test-client")
      .setIssuedAt()
      .setExpirationTime("10m")
      .sign(privateKey);
    return Response.json({
      id_token: id,
      access_token: "synthetic-access-only",
      refresh_token: "synthetic-refresh-only",
      token_type: "Bearer",
      expires_in: 3600,
      scope: "openid offline_access chatgpt.tokens.use.direct",
    });
  });

  const admin = (path, cookie, body) =>
    realFetch(base + "/admin/api/" + path, {
      method: body ? "POST" : "GET",
      headers: { cookie, "Content-Type": "application/json" },
      body: body && JSON.stringify(body),
    });
  async function getCookie() {
    return (
      await admin("login", "", { password: "oauth-test-password" })
    ).headers
      .get("set-cookie")
      .split(";")[0];
  }
  async function waitStatus(cookie, predicate) {
    for (let i = 0; i < 50; i++) {
      const status = await (await admin("channel", cookie)).json();
      if (predicate(status)) return status;
      await delay(20);
    }
    assert.fail("Expected OAuth state was not reached");
  }

  assert.equal((await admin("channel/sign-in", "", {})).status, 401);
  const cookie = await getCookie(),
    other = await getCookie();
  assert.equal((await admin("channel/sign-in", cookie, {})).status, 202);
  const started = await waitStatus(cookie, (value) => value.signIn.url);
  authorization = new URL(started.signIn.url);
  assert.equal(authorization.origin, issuer);
  assert.equal(
    authorization.searchParams.get("redirect_uri"),
    base + "/auth/callback",
  );
  assert.match(
    authorization.searchParams.get("ext_agent_host_id"),
    /^urn:uuid:/,
  );
  assert.equal((await admin("channel/sign-in", other, {})).status, 409);
  assert.deepEqual((await (await admin("channel", other)).json()).signIn, {
    status: "busy",
  });
  const callback = new URL(authorization.searchParams.get("redirect_uri"));
  callback.searchParams.set("state", "wrong-state");
  assert.equal((await realFetch(callback)).status, 400);
  assert.equal(exchanges, 0);
  callback.searchParams.set("state", authorization.searchParams.get("state"));
  callback.searchParams.set("code", "test-code");
  callback.searchParams.set("client_id", "local-test-client");
  assert.equal((await realFetch(callback)).status, 200);

  const connected = await waitStatus(
    cookie,
    (value) => value.signIn.status === "completed",
  );
  assert.equal(exchanges, 1);
  assert.equal(connected.session.identity.email, "person@example.com");
  assert.equal(connected.session.sharing, true);
  assert.equal("url" in connected.signIn, false);
  assert.doesNotMatch(
    JSON.stringify(connected),
    /synthetic-(access|refresh)-only/,
  );
  assert.doesNotMatch(
    readFileSync(join(folder, "chatgpt-auth.json"), "utf8"),
    /synthetic-(access|refresh)-only/,
  );
  assert.equal((await realFetch(callback)).status, 404);

  assert.equal(
    (await admin("channel/sign-in", cookie, { reconsent: true })).status,
    202,
  );
  const retry = await waitStatus(cookie, (value) => value.signIn.url);
  const consent = new URL(retry.signIn.url);
  assert.equal(consent.searchParams.get("prompt"), "consent");
  assert.equal(consent.searchParams.get("client_id"), "local-test-client");
  const submit = (session, url) =>
    admin("channel/sign-in/callback", session, { callbackUrl: String(url) });
  assert.equal((await submit(cookie, callback)).status, 400);
  callback.searchParams.set("state", consent.searchParams.get("state"));
  callback.searchParams.delete("client_id");
  assert.equal((await submit("", callback)).status, 401);
  assert.equal((await submit(other, callback)).status, 400);
  assert.equal((await submit(cookie, "https://example.test" + callback.pathname + callback.search)).status, 400);
  assert.equal(exchanges, 1);
  authorization = consent;
  assert.equal((await submit(cookie, callback)).status, 202);
  await waitStatus(cookie, (value) => value.signIn.status === "completed");
  assert.equal(exchanges, 2);
  assert.equal((await submit(cookie, callback)).status, 400);

  assert.equal((await admin("channel/sign-in", cookie, { reconsent: true })).status, 202);
  await waitStatus(cookie, (value) => value.signIn.url);
  await admin("channel/cancel-sign-in", cookie, {});
  const cancelled = await waitStatus(
    cookie,
    (value) => value.signIn.status === "cancelled",
  );
  assert.equal(cancelled.session.sharing, true);
  assert.equal((await admin("channel/disconnect", cookie, {})).status, 200);
  assert.equal(
    (await (await admin("channel", cookie)).json()).session.sharing,
    false,
  );
});
