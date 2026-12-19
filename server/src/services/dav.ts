// WebDAV sign-in: HTTP Basic with the username and a WebDAV password (table dav_passwords). A
// password can be limited to one project and to reading. A generated one is random, so its
// SHA-256 is enough and each request costs one lookup. One the user chose is hashed like an
// account password (PBKDF2, slow on purpose); a client makes hundreds of requests per sync, so
// what a secret verified against is remembered by its hash for a few minutes per isolate. The
// rows are still read on every request: deleting a password works at once.
import { all, now, one, placeholders, run } from "../db";
import type { Ctx, UserRow } from "../env";
import { b64decode, sha256Hex, verifyPassword } from "../lib/crypto";
import { DAV_PASSWORD_PREFIX } from "../lib/ids";

export type DavPassword = {
  id: string;
  user_id: string;
  name: string;
  secret_hash: string;
  generated: number;
  /** Only this project; null = every project the user can reach over WebDAV. */
  project_id: string | null;
  readonly: number;
  last_used_at: number | null;
  created_at: number;
};

const REMEMBER = 10 * 60_000;
/** Whether a secret is the one of a password row (a row never changes its secret), by row id and the secret's hash. */
const verified = new Map<string, { ok: boolean; until: number }>();

/**
 * The WebDAV passwords a Basic sign-in matches. A user may give several of them the same secret
 * (one per project, say): all of them count, and what the sign-in may do is what any of them
 * allows (`davScope`).
 */
export async function davCredential(c: Ctx): Promise<{ user: UserRow; passwords: DavPassword[] } | null> {
  const h = c.req.header("authorization") ?? "";
  if (!/^basic /i.test(h)) return null;
  let decoded: string;
  try {
    decoded = new TextDecoder().decode(b64decode(h.slice(6).trim()));
  } catch {
    return null;
  }
  const colon = decoded.indexOf(":");
  if (colon < 1) return null;
  const [username, secret] = [decoded.slice(0, colon), decoded.slice(colon + 1)];
  const db = c.env.DB;
  const user = await one<UserRow>(db, "SELECT * FROM users WHERE username = ? COLLATE NOCASE AND status = 'active'", username);
  if (!user || !secret) return null;

  let passwords: DavPassword[];
  if (secret.startsWith(DAV_PASSWORD_PREFIX)) {
    passwords = await all<DavPassword>(db, "SELECT * FROM dav_passwords WHERE secret_hash = ? AND user_id = ? AND generated = 1", await sha256Hex(secret), user.id);
  } else {
    const rows = await all<DavPassword>(db, "SELECT * FROM dav_passwords WHERE user_id = ? AND generated = 0 LIMIT 20", user.id);
    const hash = await sha256Hex(`${user.id}\0${secret}`);
    passwords = [];
    for (const row of rows) {
      const key = `${row.id}:${hash}`;
      let hit = verified.get(key);
      if (!hit || hit.until <= now()) {
        hit = { ok: await verifyPassword(secret, row.secret_hash), until: now() + REMEMBER };
        if (verified.size > 1000) verified.clear();
        verified.set(key, hit);
      }
      if (hit.ok) passwords.push(row);
    }
  }
  if (passwords.length === 0) return null;
  // One write per hour per password at most.
  const stale = passwords.filter((p) => now() - (p.last_used_at ?? 0) > 3_600_000).map((p) => p.id);
  if (stale.length) c.executionCtx.waitUntil(run(db, `UPDATE dav_passwords SET last_used_at = ? WHERE id IN (${placeholders(stale.length)})`, now(), ...stale));
  return { user, passwords };
}

/** What a sign-in may do: the projects it is limited to (null = any) and, per project, whether it may write. */
export function davScope(passwords: DavPassword[]) {
  const projects = passwords.some((p) => p.project_id === null) ? null : [...new Set(passwords.map((p) => p.project_id!))];
  const writes = (projectId: string) => passwords.some((p) => !p.readonly && (p.project_id === null || p.project_id === projectId));
  return { projects, writes };
}

export const toDavPassword = (p: DavPassword & { project_name?: string | null }) => ({
  id: p.id,
  name: p.name,
  generated: !!p.generated,
  project_id: p.project_id,
  project_name: p.project_name ?? null,
  readonly: !!p.readonly,
  last_used_at: p.last_used_at,
  created_at: p.created_at,
});
