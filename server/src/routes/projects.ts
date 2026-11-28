import { Hono } from "hono";
import { requireFullAccess, requireUser } from "../auth";
import { all, now, one, run, stmt, type DB, type Stmt } from "../db";
import type { AppEnv } from "../env";
import { badRequest, conflict, forbidden, notConfigured, notFound, storageDisabled } from "../lib/errors";
import { body, oneOf, projectName, str } from "../lib/http";
import { newId } from "../lib/ids";
import { cappedRole, deleteProjectStmts, LIVE_PROJECT, loadProject, PROJECT_SELECT, toProject, type ProjectRow } from "../services/projects";
import { callerScope, insufficientScope, scopeRank } from "../services/scope";

const r = new Hono<AppEnv>();

const nameTaken = () => conflict("name_taken", "you already have a project with this name");

/**
 * Checks that `name` is free for the owner. A project of that name on a backend being deleted is
 * gone for users but holds the name until GC deletes it; the returned statements delete it now.
 */
async function claimName(db: DB, ownerId: string, name: string): Promise<Stmt[]> {
  const p = await one<{ id: string; storage_status: string | null }>(
    db,
    `SELECT p.id, st.status AS storage_status FROM projects p LEFT JOIN storages st ON st.id = p.storage_id
     WHERE p.owner_id = ? AND p.name = ? COLLATE NOCASE AND p.status = 'active'`,
    ownerId,
    name,
  );
  if (!p) return [];
  if (p.storage_status !== "deleting") throw nameTaken();
  return deleteProjectStmts(db, p);
}

r.get("/", async (c) => {
  const u = requireUser(c);
  const rows = await all<ProjectRow>(
    c.env.DB,
    `${PROJECT_SELECT} WHERE m.role IS NOT NULL AND ${LIVE_PROJECT} ORDER BY p.updated_at DESC`,
    u.id,
  );
  // A limited token sees the projects of its scope, with the role it acts with. An admin's also
  // sees the projects granted to it by id, which an admin can open without being a member.
  const scope = callerScope(c);
  if (!scope) return c.json({ projects: rows.map((p) => toProject(c, p)) });
  const granted = u.role === "admin" ? Object.keys(scope.projects).filter((id) => !rows.some((p) => p.id === id)) : [];
  if (granted.length) {
    const extra = await all<ProjectRow>(
      c.env.DB,
      `${PROJECT_SELECT} WHERE p.id IN (SELECT value FROM json_each(?)) AND ${LIVE_PROJECT}`,
      u.id,
      JSON.stringify(granted),
    );
    rows.push(...extra.map((p) => ({ ...p, role: p.role ?? "owner" })));
    rows.sort((a, b) => b.updated_at - a.updated_at);
  }
  const visible = rows.filter((p) => scopeRank(scope, p.id) > 0).map((p) => ({ ...p, role: cappedRole(p.role, scopeRank(scope, p.id)) }));
  return c.json({ projects: visible.map((p) => toProject(c, p)) });
});

/** The backend a new project goes to: the one asked for, or the default. Must be active. */
async function newProjectStorage(db: DB, storageId: unknown): Promise<string> {
  const storage = storageId
    ? await one<{ id: string; status: string }>(db, "SELECT id, status FROM storages WHERE id = ? AND status != 'deleting'", storageId)
    : await one<{ id: string; status: string }>(db, "SELECT id, status FROM storages WHERE status = 'active' ORDER BY is_default DESC, created_at LIMIT 1");
  if (!storage) throw storageId ? notFound("storage") : notConfigured("no storage backend configured yet; ask an admin");
  if (storage.status !== "active") throw storageDisabled();
  return storage.id;
}

r.post("/", async (c) => {
  const db = c.env.DB;
  const u = requireFullAccess(c);
  const b = await body(c);
  const name = projectName(b.name);
  const description = typeof b.description === "string" ? b.description.trim().slice(0, 1000) : "";
  const storageId = await newProjectStorage(db, b.storage_id);
  const release = await claimName(db, u.id, name);

  const id = newId();
  const t = now();
  // The insert checks again that the backend is active: it may have been disabled, deleted or
  // removed (when it was unused) since it was read. Releasing the old name is harmless either way.
  const results = await db.batch([
    ...release,
    stmt(
      db,
      `INSERT INTO projects (id, name, description, owner_id, storage_id, created_at, updated_at)
       SELECT ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM storages WHERE id = ? AND status = 'active')`,
      id,
      name,
      description,
      u.id,
      storageId,
      t,
      t,
      storageId,
    ),
    stmt(
      db,
      "INSERT INTO project_members (project_id, user_id, role, created_at) SELECT ?, ?, 'owner', ? WHERE EXISTS (SELECT 1 FROM projects WHERE id = ?)",
      id,
      u.id,
      t,
      id,
    ),
  ]);
  if (!results[release.length].meta.changes) {
    await newProjectStorage(db, b.storage_id); // the reason, when it can still be read
    throw storageDisabled();
  }
  return c.json(toProject(c, await loadProject(c, id, "viewer", { disabled: true })), 201);
});

r.get("/:id", async (c) => c.json(toProject(c, await loadProject(c, c.req.param("id"), "viewer", { disabled: true }))));

r.patch("/:id", async (c) => {
  const p = await loadProject(c, c.req.param("id"), "owner");
  const b = await body(c);
  const name = b.name === undefined ? p.name : projectName(b.name);
  const description = typeof b.description === "string" ? b.description.trim().slice(0, 1000) : p.description;
  const release = name.toLowerCase() !== p.name.toLowerCase() ? await claimName(c.env.DB, p.owner_id, name) : [];
  const webdav = b.webdav_enabled === undefined ? p.webdav_enabled : b.webdav_enabled === true;
  await c.env.DB.batch([
    ...release,
    stmt(
      c.env.DB,
      "UPDATE projects SET name = ?, description = ?, webdav_enabled = ?, updated_at = ? WHERE id = ?",
      name,
      description,
      webdav,
      now(),
      p.id,
    ),
  ]);
  return c.json(toProject(c, await loadProject(c, p.id, "viewer")));
});

r.delete("/:id", async (c) => {
  const p = await loadProject(c, c.req.param("id"), "owner", { disabled: true });
  await c.env.DB.batch(deleteProjectStmts(c.env.DB, p));
  return c.body(null, 204);
});

// ---- Members

type MemberRow = { id: string; username: string; display_name: string | null; email: string | null; role: string; created_at: number };

const toMember = (m: MemberRow) => ({
  user: { id: m.id, username: m.username, display_name: m.display_name, email: m.email },
  role: m.role,
  created_at: m.created_at,
});

const MEMBER_SELECT = `
  SELECT u.id, u.username, u.display_name, u.email, m.role, m.created_at
  FROM project_members m JOIN users u ON u.id = m.user_id`;

r.get("/:id/members", async (c) => {
  const p = await loadProject(c, c.req.param("id"), "viewer");
  const rows = await all<MemberRow>(
    c.env.DB,
    `${MEMBER_SELECT} WHERE m.project_id = ?
     ORDER BY CASE m.role WHEN 'owner' THEN 0 WHEN 'editor' THEN 1 ELSE 2 END, u.username`,
    p.id,
  );
  return c.json({ members: rows.map(toMember) });
});

r.post("/:id/members", async (c) => {
  const p = await loadProject(c, c.req.param("id"), "owner");
  const b = await body(c);
  const who = str(b.user, "user", 254);
  const role = oneOf(b.role ?? "viewer", "role", ["editor", "viewer"] as const);
  const target = await one<{ id: string }>(
    c.env.DB,
    "SELECT id FROM users WHERE status = 'active' AND (username = ? COLLATE NOCASE OR email = ? COLLATE NOCASE) LIMIT 1",
    who,
    who,
  );
  if (!target) throw notFound("user");
  if (await one(c.env.DB, "SELECT 1 AS x FROM project_members WHERE project_id = ? AND user_id = ?", p.id, target.id))
    throw conflict("conflict", "user is already a member");
  await run(c.env.DB, "INSERT INTO project_members (project_id, user_id, role, created_at) VALUES (?, ?, ?, ?)", p.id, target.id, role, now());
  const m = await one<MemberRow>(c.env.DB, `${MEMBER_SELECT} WHERE m.project_id = ? AND m.user_id = ?`, p.id, target.id);
  return c.json(toMember(m!), 201);
});

r.patch("/:id/members/:userId", async (c) => {
  const p = await loadProject(c, c.req.param("id"), "owner");
  const userId = c.req.param("userId");
  const role = oneOf((await body(c)).role, "role", ["editor", "viewer"] as const);
  if (userId === p.owner_id) throw badRequest("the owner's role cannot be changed");
  if (!(await run(c.env.DB, "UPDATE project_members SET role = ? WHERE project_id = ? AND user_id = ?", role, p.id, userId)))
    throw notFound("member");
  const m = await one<MemberRow>(c.env.DB, `${MEMBER_SELECT} WHERE m.project_id = ? AND m.user_id = ?`, p.id, userId);
  return c.json(toMember(m!));
});

r.delete("/:id/members/:userId", async (c) => {
  const u = requireUser(c);
  const userId = c.req.param("userId");
  // Members may leave on their own; everything else needs the owner.
  const p = await loadProject(c, c.req.param("id"), userId === u.id ? "viewer" : "owner");
  if (userId === u.id && scopeRank(callerScope(c), p.id) < 3) throw insufficientScope("leaving a project needs manage access");
  if (userId === p.owner_id) throw forbidden("the owner cannot leave; delete the project instead");
  if (!(await run(c.env.DB, "DELETE FROM project_members WHERE project_id = ? AND user_id = ?", p.id, userId))) throw notFound("member");
  return c.body(null, 204);
});

export default r;
