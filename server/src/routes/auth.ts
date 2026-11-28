import { Hono } from "hono";
import { clearSessionCookie, clientName, createSession, NO_EXPIRY, requireFullAccess, setSessionCookie } from "../auth";
import { all, now, one, run, stmt } from "../db";
import type { AppEnv, UserRow } from "../env";
import { decrypt, encrypt, hashPassword, sha256Hex, verifyPassword } from "../lib/crypto";
import { ApiError, badRequest, conflict, forbidden, notFound, unauthorized } from "../lib/errors";
import { body, int, password, str } from "../lib/http";
import { DAV_PASSWORD_PREFIX, newApiKey, newDavPassword, newId } from "../lib/ids";
import { newTotpSecret, otpauthUrl, verifyTotp } from "../lib/totp";
import { toDavPassword, type DavPassword } from "../services/dav";
import { loadProject } from "../services/projects";
import { checkScopeProjects, describeScope, describeScopes, parseScope, scopeInput, scopeJson } from "../services/scope";
import { getSettings } from "../services/settings";
import { toUser } from "../services/users";

const MAX_MFA_FAILURES = 5;
const invalidCode = () => new ApiError(400, "invalid_code", "wrong verification code");

const r = new Hono<AppEnv>();

r.post("/login", async (c) => {
  const b = await body(c);
  const login = str(b.username, "username", 254);
  const pw = str(b.password, "password", 256);
  const u = await one<UserRow>(
    c.env.DB,
    "SELECT * FROM users WHERE username = ? COLLATE NOCASE OR (email = ? COLLATE NOCASE AND password_hash IS NOT NULL) LIMIT 1",
    login,
    login,
  );
  if (!u || !(await verifyPassword(pw, u.password_hash)))
    throw new ApiError(401, "invalid_credentials", "wrong username or password");
  if (u.status !== "active") throw new ApiError(403, "account_disabled", "account disabled");

  const pending = !!u.totp_enabled;
  setSessionCookie(c, await createSession(c, u.id, "web", clientName(c), pending));
  if (!pending) await run(c.env.DB, "UPDATE users SET last_login_at = ? WHERE id = ?", now(), u.id);
  return c.json({ user: toUser(u, await getSettings(c.env.DB)), mfa_required: pending });
});

// Completes a session that is waiting for the TOTP step (password or OIDC login).
r.post("/mfa", async (c) => {
  const u = c.get("user");
  const sess = c.get("session");
  if (!u || !sess) throw unauthorized();
  const s = await getSettings(c.env.DB);
  if (!sess.mfa_pending) return c.json({ user: toUser(u, s) });

  const code = str((await body(c)).code, "code", 16);
  if (!u.totp_secret || !(await verifyTotp(await decrypt(c.env.APP_SECRET, u.totp_secret), code))) {
    const fails = await one<{ mfa_failures: number }>(
      c.env.DB,
      "UPDATE sessions SET mfa_failures = mfa_failures + 1 WHERE id = ? RETURNING mfa_failures",
      sess.id,
    );
    if ((fails?.mfa_failures ?? 0) >= MAX_MFA_FAILURES) {
      // Too many guesses: throw the session away so the attacker has to pass the first factor again.
      await run(c.env.DB, "DELETE FROM sessions WHERE id = ?", sess.id);
      clearSessionCookie(c);
      throw unauthorized("too many invalid codes, please sign in again");
    }
    throw invalidCode();
  }
  await c.env.DB.batch([
    c.env.DB.prepare("UPDATE sessions SET mfa_pending = 0, mfa_failures = 0 WHERE id = ?").bind(sess.id),
    c.env.DB.prepare("UPDATE users SET last_login_at = ? WHERE id = ?").bind(now(), u.id),
  ]);
  return c.json({ user: toUser(u, s) });
});

r.post("/logout", async (c) => {
  const sess = c.get("session");
  if (sess) await run(c.env.DB, "DELETE FROM sessions WHERE id = ?", sess.id);
  clearSessionCookie(c);
  return c.body(null, 204);
});

r.get("/me", async (c) => {
  const u = c.get("user");
  if (!u) throw unauthorized();
  const sess = c.get("session");
  return c.json({
    user: toUser(u, await getSettings(c.env.DB)),
    mfa_pending: !!sess?.mfa_pending,
    scope: await describeScope(c.env.DB, sess?.scope ?? null),
  });
});

// ---- Account settings: full-access tokens only (a limited CLI token cannot widen itself by
// creating keys, approving logins or changing the password; see services/scope.ts).

// ---- TOTP management

r.post("/totp/setup", async (c) => {
  const u = requireFullAccess(c);
  if (u.totp_enabled) throw conflict("conflict", "two-factor authentication is already enabled");
  const secret = newTotpSecret();
  await run(c.env.DB, "UPDATE users SET totp_secret = ? WHERE id = ?", await encrypt(c.env.APP_SECRET, secret), u.id);
  const s = await getSettings(c.env.DB);
  return c.json({ secret, otpauth_url: otpauthUrl(secret, u.username, s.site.name) });
});

r.post("/totp/enable", async (c) => {
  const u = requireFullAccess(c);
  const code = str((await body(c)).code, "code", 16);
  if (u.totp_enabled) throw conflict("conflict", "two-factor authentication is already enabled");
  if (!u.totp_secret) throw conflict("conflict", "call /api/auth/totp/setup first");
  if (!(await verifyTotp(await decrypt(c.env.APP_SECRET, u.totp_secret), code))) throw invalidCode();
  await run(c.env.DB, "UPDATE users SET totp_enabled = 1 WHERE id = ?", u.id);
  return c.body(null, 204);
});

r.post("/totp/disable", async (c) => {
  const u = requireFullAccess(c);
  const code = str((await body(c)).code, "code", 16);
  if (!u.totp_enabled || !u.totp_secret) throw conflict("conflict", "two-factor authentication is not enabled");
  if (!(await verifyTotp(await decrypt(c.env.APP_SECRET, u.totp_secret), code))) throw invalidCode();
  await run(c.env.DB, "UPDATE users SET totp_enabled = 0, totp_secret = NULL WHERE id = ?", u.id);
  return c.body(null, 204);
});

// ---- Local password (bootstrap admin, or admins adding a fallback login)

r.post("/password", async (c) => {
  const u = requireFullAccess(c);
  const b = await body(c);
  if (u.password_hash) {
    if (!(await verifyPassword(String(b.current_password ?? ""), u.password_hash)))
      throw new ApiError(401, "invalid_credentials", "current password is wrong");
  } else if (u.role !== "admin") {
    throw forbidden("only admins can add a local password");
  }
  const hash = await hashPassword(password(b.new_password, "new_password"));
  await c.env.DB.batch([
    c.env.DB.prepare("UPDATE users SET password_hash = ? WHERE id = ?").bind(hash, u.id),
    // Sign out everywhere else.
    c.env.DB.prepare("DELETE FROM sessions WHERE user_id = ? AND id != ?").bind(u.id, c.get("session")!.id),
  ]);
  return c.body(null, 204);
});

// ---- Sessions (web logins and CLI tokens)

r.get("/sessions", async (c) => {
  const u = requireFullAccess(c);
  const current = c.get("session")!.id;
  const rows = await all<{
    id: string;
    kind: string;
    name: string | null;
    created_at: number;
    last_used_at: number;
    expires_at: number;
    api_key_name: string | null;
    scope: string | null;
  }>(
    c.env.DB,
    `SELECT s.id, s.kind, s.name, s.created_at, s.last_used_at, s.expires_at, k.name AS api_key_name, s.scope
     FROM sessions s LEFT JOIN api_keys k ON k.id = s.api_key_id
     WHERE s.user_id = ? AND s.expires_at > ? AND s.mfa_pending = 0 ORDER BY s.last_used_at DESC`,
    u.id,
    now(),
  );
  const scopes = await describeScopes(c.env.DB, rows.map((s) => parseScope(s.scope)));
  return c.json({
    sessions: rows.map((s, i) => ({
      ...s,
      expires_at: s.expires_at >= NO_EXPIRY ? null : s.expires_at,
      current: s.id === current,
      scope: scopes[i],
    })),
  });
});

r.delete("/sessions/:id", async (c) => {
  const u = requireFullAccess(c);
  const n = await run(c.env.DB, "DELETE FROM sessions WHERE id = ? AND user_id = ?", c.req.param("id"), u.id);
  if (!n) throw notFound("session");
  if (c.req.param("id") === c.get("session")!.id) clearSessionCookie(c);
  return c.body(null, 204);
});

// ---- API keys: credentials for unattended CLI logins (`blift login --api-key`, install.sh with
// BLIFT_API_KEY). Every use creates a CLI session; only the key's SHA-256 is stored and the key
// itself is shown once, when it is created. session_ttl sets how long those sessions last
// (seconds; null = until revoked: signed out in the sessions list or together with the key).

/** Default lifetime of a key's sessions: that of a device-flow CLI login. */
const DEFAULT_SESSION_TTL = 90 * 86400;

type ApiKeyRow = {
  id: string;
  name: string;
  prefix: string;
  max_uses: number | null;
  use_count: number;
  expires_at: number | null;
  session_ttl: number | null;
  last_used_at: number | null;
  created_at: number;
  session_count: number;
  /** JSON (services/scope.ts); null = full access. */
  scope: string | null;
};

const toApiKey = (k: ApiKeyRow, scope: Awaited<ReturnType<typeof describeScope>>) => ({
  id: k.id,
  name: k.name,
  prefix: k.prefix,
  max_uses: k.max_uses,
  use_count: k.use_count,
  expires_at: k.expires_at,
  session_ttl: k.session_ttl,
  last_used_at: k.last_used_at,
  created_at: k.created_at,
  session_count: k.session_count,
  scope,
});

r.get("/api-keys", async (c) => {
  const u = requireFullAccess(c);
  const rows = await all<ApiKeyRow>(
    c.env.DB,
    `SELECT k.*, (SELECT COUNT(*) FROM sessions s WHERE s.api_key_id = k.id AND s.expires_at > ?) AS session_count
     FROM api_keys k WHERE k.user_id = ? ORDER BY k.created_at DESC`,
    now(),
    u.id,
  );
  const scopes = await describeScopes(c.env.DB, rows.map((k) => parseScope(k.scope)));
  return c.json({ api_keys: rows.map((k, i) => toApiKey(k, scopes[i])) });
});

r.post("/api-keys", async (c) => {
  const u = requireFullAccess(c);
  const b = await body(c);
  const name = str(b.name, "name", 100);
  const maxUses = b.max_uses == null ? null : int(b.max_uses, "max_uses", 1, 1_000_000);
  const expiresIn = b.expires_in == null ? null : int(b.expires_in, "expires_in", 60, 3650 * 86400);
  const sessionTtl =
    b.session_ttl === undefined ? DEFAULT_SESSION_TTL : b.session_ttl === null ? null : int(b.session_ttl, "session_ttl", 86400, 3650 * 86400);
  const scope = scopeInput(b.scope);
  await checkScopeProjects(c.env.DB, u, scope);
  const key = newApiKey();
  const row: ApiKeyRow = {
    id: newId(),
    name,
    prefix: key.slice(0, 11),
    max_uses: maxUses,
    use_count: 0,
    expires_at: expiresIn ? now() + expiresIn * 1000 : null,
    session_ttl: sessionTtl,
    last_used_at: null,
    created_at: now(),
    session_count: 0,
    scope: scopeJson(scope),
  };
  await run(
    c.env.DB,
    "INSERT INTO api_keys (id, user_id, name, key_hash, prefix, max_uses, expires_at, session_ttl, scope, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    row.id,
    u.id,
    row.name,
    await sha256Hex(key),
    row.prefix,
    row.max_uses,
    row.expires_at,
    row.session_ttl,
    row.scope,
    row.created_at,
  );
  return c.json({ ...toApiKey(row, await describeScope(c.env.DB, scope)), key }, 201);
});

// ?revoke_sessions=1 also signs out the CLI sessions created with the key.
r.delete("/api-keys/:id", async (c) => {
  const u = requireFullAccess(c);
  const id = c.req.param("id");
  const db = c.env.DB;
  const stmts = [stmt(db, "DELETE FROM api_keys WHERE id = ? AND user_id = ?", id, u.id)];
  if (c.req.query("revoke_sessions") === "1")
    stmts.push(stmt(db, "DELETE FROM sessions WHERE api_key_id = ? AND user_id = ?", id, u.id));
  const [res] = await db.batch(stmts);
  if (!res.meta.changes) throw notFound("API key");
  return c.body(null, 204);
});

// ---- WebDAV passwords: what WebDAV clients sign in with (see services/dav.ts)

r.get("/dav-passwords", async (c) => {
  const u = requireFullAccess(c);
  const rows = await all<DavPassword & { project_name: string | null }>(
    c.env.DB,
    `SELECT d.*, p.name AS project_name FROM dav_passwords d LEFT JOIN projects p ON p.id = d.project_id AND p.status = 'active'
     WHERE d.user_id = ? ORDER BY d.created_at DESC`,
    u.id,
  );
  return c.json({ dav_passwords: rows.map(toDavPassword) });
});

r.post("/dav-passwords", async (c) => {
  const u = requireFullAccess(c);
  const b = await body(c);
  const name = str(b.name, "name", 100);
  const projectId = b.project_id ? (await loadProject(c, str(b.project_id, "project_id", 64), "viewer")).id : null;
  // The user's own password (10+ characters, it guards files), or a generated one.
  const chosen = b.password == null || b.password === "" ? null : String(b.password);
  if (chosen !== null && (chosen.length < 10 || chosen.length > 128 || chosen.startsWith(DAV_PASSWORD_PREFIX)))
    throw badRequest("password must be 10-128 characters");
  if ((await one<{ n: number }>(c.env.DB, "SELECT COUNT(*) AS n FROM dav_passwords WHERE user_id = ?", u.id))!.n >= 20)
    throw badRequest("at most 20 WebDAV passwords");
  const secret = chosen ?? newDavPassword();
  const row: DavPassword = {
    id: newId(),
    user_id: u.id,
    name,
    secret_hash: chosen ? await hashPassword(chosen) : await sha256Hex(secret),
    generated: chosen ? 0 : 1,
    project_id: projectId,
    readonly: b.readonly === true ? 1 : 0,
    last_used_at: null,
    created_at: now(),
  };
  await run(
    c.env.DB,
    "INSERT INTO dav_passwords (id, user_id, name, secret_hash, generated, project_id, readonly, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    row.id,
    row.user_id,
    row.name,
    row.secret_hash,
    row.generated,
    row.project_id,
    row.readonly,
    row.created_at,
  );
  // A generated password is shown this once; a chosen one is not echoed.
  return c.json({ ...toDavPassword(row), username: u.username, ...(chosen ? {} : { password: secret }) }, 201);
});

r.delete("/dav-passwords/:id", async (c) => {
  const u = requireFullAccess(c);
  if (!(await run(c.env.DB, "DELETE FROM dav_passwords WHERE id = ? AND user_id = ?", c.req.param("id"), u.id))) throw notFound("WebDAV password");
  return c.body(null, 204);
});

export default r;
