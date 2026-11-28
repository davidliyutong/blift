// Token scopes: a CLI session (device flow or API key) can be limited to some projects, each with
// an access level, plus a level for every other project. The scope is JSON on the session row,
// copied from the API key or the approved login request when the session is created, so checking
// it costs no query: authenticate() reads that row anyway. It never changes afterwards.
// See "Token scopes" in docs/API.md.
import { all, chunks, placeholders, type DB } from "../db";
import type { Ctx } from "../env";
import { ApiError, badRequest, notFound } from "../lib/errors";

export const ACCESS = ["read", "write", "manage"] as const;
export type Access = (typeof ACCESS)[number];
export type Scope = { others: Access | "none"; projects: Record<string, Access> };

/** Comparable with project roles: viewer 1, editor 2, owner 3. */
export const ACCESS_RANK: Record<Access | "none", number> = { none: 0, read: 1, write: 2, manage: 3 };
const LEVEL = ["none", "read", "write", "manage"] as const;
const MAX_PROJECTS = 100;

export const insufficientScope = (message: string) => new ApiError(403, "insufficient_scope", message);

/** A stored scope; null = full access. Unreadable JSON grants nothing. */
export function parseScope(raw: string | null | undefined): Scope | null {
  if (!raw) return null;
  try {
    const s = JSON.parse(raw) as Scope;
    if (s && typeof s.projects === "object" && s.others) return s;
  } catch {
    // fall through
  }
  return { others: "none", projects: {} };
}

export const scopeJson = (s: Scope | null) => (s ? JSON.stringify(s) : null);

/** The caller's scope (null: full access, also for requests without a session such as WebDAV). */
export const callerScope = (c: Ctx) => c.get("session")?.scope ?? null;

/** What `scope` allows in a project, as a rank (0 = nothing, 3 = everything the user may do). */
export const scopeRank = (scope: Scope | null, projectId: string) =>
  scope ? ACCESS_RANK[scope.projects[projectId] ?? scope.others] : 3;

export const levelName = (rank: number) => LEVEL[rank];

/** A scope from a request body; null or undefined = full access. */
export function scopeInput(v: unknown): Scope | null {
  if (v == null) return null;
  if (typeof v !== "object" || Array.isArray(v)) throw badRequest("scope must be an object or null");
  const b = v as { projects?: unknown; others?: unknown };
  const others = b.others ?? "none";
  if (others !== "none" && !ACCESS.includes(others as Access)) throw badRequest('scope.others must be "none", "read", "write" or "manage"');
  const list = b.projects ?? [];
  if (!Array.isArray(list)) throw badRequest("scope.projects must be an array");
  if (list.length > MAX_PROJECTS) throw badRequest(`a scope takes at most ${MAX_PROJECTS} projects`);
  const projects: Record<string, Access> = {};
  for (const g of list as { project_id?: unknown; access?: unknown }[]) {
    if (typeof g?.project_id !== "string" || !g.project_id || g.project_id.length > 64) throw badRequest("scope.projects[].project_id is required");
    if (!ACCESS.includes(g.access as Access)) throw badRequest('scope.projects[].access must be "read", "write" or "manage"');
    if (projects[g.project_id]) throw badRequest("a project appears twice in scope.projects");
    projects[g.project_id] = g.access as Access;
  }
  if (others === "none" && list.length === 0) throw badRequest("the scope grants nothing: add projects or set others");
  return { others: others as Scope["others"], projects };
}

/** Checks that every project of `scope` is one the user can open (a member, or any for admins). */
export async function checkScopeProjects(db: DB, user: { id: string; role: string }, scope: Scope | null) {
  const ids = scope ? Object.keys(scope.projects) : [];
  const found = new Set<string>();
  for (const part of chunks(ids, 90)) {
    const rows = await all<{ id: string }>(
      db,
      `SELECT p.id FROM projects p LEFT JOIN storages st ON st.id = p.storage_id
       WHERE p.id IN (${placeholders(part.length)}) AND p.status = 'active' AND COALESCE(st.status, 'active') != 'deleting'
         AND (? = 'admin' OR EXISTS (SELECT 1 FROM project_members m WHERE m.project_id = p.id AND m.user_id = ?))`,
      ...part,
      user.role,
      user.id,
    );
    for (const r of rows) found.add(r.id);
  }
  const missing = ids.find((id) => !found.has(id));
  if (missing) throw notFound(`project ${missing}`);
}

export type ScopeView = {
  others: Scope["others"];
  projects: { project_id: string; access: Access; project_name: string | null; owner_username: string | null }[];
};

/** The API shape of scopes, with the names of their projects (one query per 90 projects). */
export async function describeScopes(db: DB, scopes: (Scope | null)[]): Promise<(ScopeView | null)[]> {
  const ids = [...new Set(scopes.flatMap((s) => (s ? Object.keys(s.projects) : [])))];
  const names = new Map<string, { name: string; owner: string | null }>();
  for (const part of chunks(ids, 90)) {
    const rows = await all<{ id: string; name: string; owner: string | null }>(
      db,
      `SELECT p.id, p.name, u.username AS owner FROM projects p LEFT JOIN users u ON u.id = p.owner_id
       LEFT JOIN storages st ON st.id = p.storage_id
       WHERE p.id IN (${placeholders(part.length)}) AND p.status = 'active' AND COALESCE(st.status, 'active') != 'deleting'`,
      ...part,
    );
    for (const r of rows) names.set(r.id, { name: r.name, owner: r.owner });
  }
  return scopes.map(
    (s) =>
      s && {
        others: s.others,
        projects: Object.entries(s.projects).map(([id, access]) => ({
          project_id: id,
          access,
          project_name: names.get(id)?.name ?? null,
          owner_username: names.get(id)?.owner ?? null,
        })),
      },
  );
}

export const describeScope = async (db: DB, scope: Scope | null) => (await describeScopes(db, [scope]))[0];
