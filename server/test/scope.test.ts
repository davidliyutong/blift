// Token scopes (services/scope.ts): limited CLI tokens from the device flow and from API keys.
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app";
import { migrate } from "../src/db/migrations";
import { NodeD1 } from "../src/db/node-sqlite";
import { sha256Hex } from "../src/lib/crypto";

const SECRET = "test-secret-0123456789abcdef0123456789";

// alice owns A and C and edits B (bob's); D is bob's alone. root is an admin in none of them.
async function setup() {
  const db = new NodeD1(":memory:");
  await migrate(db);
  const exec = (sql: string, ...v: unknown[]) => db.prepare(sql).bind(...v).run();
  await exec(
    "INSERT INTO storages (id, name, provider, endpoint, region, bucket, access_key_id, secret_access_key, created_at, updated_at) VALUES ('st', 's', 'other', 'http://x', 'r', 'b', 'k', 'x', 1, 1)",
  );
  for (const [id, role] of [["alice", "user"], ["bob", "user"], ["root", "admin"]])
    await exec("INSERT INTO users (id, username, role, created_at) VALUES (?, ?, ?, 1)", id, id, role);
  for (const [id, owner] of [["A", "alice"], ["B", "bob"], ["C", "alice"], ["D", "bob"]]) {
    await exec("INSERT INTO projects (id, name, owner_id, storage_id, created_at, updated_at) VALUES (?, ?, ?, 'st', 1, 1)", id, `p${id}`, owner);
    await exec("INSERT INTO project_members (project_id, user_id, role, created_at) VALUES (?, ?, 'owner', 1)", id, owner);
  }
  await exec("INSERT INTO project_members (project_id, user_id, role, created_at) VALUES ('B', 'alice', 'editor', 1)");
  for (const user of ["alice", "bob", "root"])
    await exec(
      "INSERT INTO sessions (id, user_id, kind, created_at, expires_at, last_used_at) VALUES (?, ?, 'web', 1, ?, ?)",
      await sha256Hex(`${user}-full`),
      user,
      Date.now() + 3_600_000,
      Date.now(),
    );
  const app = createApp();
  const env = { DB: db, APP_SECRET: SECRET, PUBLIC_URL: "https://files.example.com" };
  const ctx = { waitUntil: () => {}, passThroughOnException: () => {}, props: {} };
  /** A JSON request; `raw` sends its text as the body instead. */
  const call = async (token: string | null, method: string, path: string, body?: unknown, raw?: string) => {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (token) headers.authorization = `Bearer ${token}`;
    const payload = raw ?? (body === undefined || method === "GET" ? undefined : JSON.stringify(body));
    const res = await app.fetch(new Request(`https://files.example.com${path}`, { method, headers, body: payload }), env, ctx as never);
    const text = await res.text();
    const json = text ? JSON.parse(text) : null;
    return { status: res.status, body: json, code: json?.error?.code as string | undefined };
  };
  /** Signs in through the device flow, approved by `approver` with `scope`. */
  const deviceLogin = async (approver: string, scope?: unknown) => {
    const start = await call(null, "POST", "/api/cli/login", { client_name: "test" });
    const approve = await call(`${approver}-full`, "POST", `/api/cli/login/${start.body.user_code}/approve`, scope === undefined ? {} : { scope });
    if (approve.status !== 204) return { approve, token: "", scope: null };
    const poll = await call(null, "POST", "/api/cli/login/poll", { device_code: start.body.device_code });
    return { approve, token: poll.body.token as string, scope: poll.body.scope };
  };
  return { db, exec, call, deviceLogin };
}

const names = (r: { body: { projects: { id: string; role: string }[] } }) => r.body.projects.map((p) => `${p.id}:${p.role}`).sort();

describe("token scopes", () => {
  it("limit a device-flow token to the projects and access chosen when approving", async () => {
    const { call, deviceLogin } = await setup();
    const { token, scope } = await deviceLogin("alice", { projects: [{ project_id: "A", access: "read" }, { project_id: "B", access: "write" }] });
    expect(scope).toEqual({
      others: "none",
      projects: [
        { project_id: "A", access: "read", project_name: "pA", owner_username: "alice" },
        { project_id: "B", access: "write", project_name: "pB", owner_username: "bob" },
      ],
    });
    expect((await call(token, "GET", "/api/auth/me")).body.scope).toEqual(scope);

    // Only its projects, with the role it acts with (alice owns A, but the token reads).
    expect(names(await call(token, "GET", "/api/projects"))).toEqual(["A:viewer", "B:editor"]);
    expect((await call(token, "GET", "/api/projects/A")).body.role).toBe("viewer");
    expect((await call(token, "GET", "/api/projects/C")).status).toBe(404);
    expect((await call(token, "GET", "/api/projects/A/blobs")).status).toBe(200);
    expect((await call(token, "POST", "/api/projects/A/dirs", { path: "x" })).code).toBe("insufficient_scope");
    expect((await call(token, "POST", "/api/projects/B/dirs", { path: "x" })).status).toBe(201);
    expect((await call(token, "PATCH", "/api/projects/A", { name: "renamed" })).code).toBe("insufficient_scope");
    expect((await call(token, "DELETE", "/api/projects/B/members/alice")).code).toBe("insufficient_scope");
    // Still the user's role first: alice only edits B.
    expect((await call(token, "PATCH", "/api/projects/B", { name: "x" })).code).toBe("forbidden");

    // Nothing outside its projects: account settings, new projects, approvals, admin.
    for (const [method, path] of [
      ["GET", "/api/auth/api-keys"],
      ["POST", "/api/auth/api-keys"],
      ["GET", "/api/auth/sessions"],
      ["POST", "/api/auth/dav-passwords"],
      ["POST", "/api/auth/password"],
      ["POST", "/api/projects"],
    ])
      expect((await call(token, method, path, {})).code, `${method} ${path}`).toBe("insufficient_scope");
    const other = await call(null, "POST", "/api/cli/login", {});
    expect((await call(token, "POST", `/api/cli/login/${other.body.user_code}/approve`, {})).code).toBe("insufficient_scope");
    expect((await call(token, "GET", "/api/storages")).status).toBe(200);
    expect((await call(token, "POST", "/api/auth/logout")).status).toBe(204);
    expect((await call(token, "GET", "/api/projects")).status).toBe(401);
  });

  it("only list and delete the shares of their projects", async () => {
    const { call, deviceLogin } = await setup();
    const { token } = await deviceLogin("alice", { projects: [{ project_id: "A", access: "read" }, { project_id: "B", access: "write" }] });
    const onA = await call("alice-full", "POST", "/api/shares", { project_id: "A" });
    const onC = await call("alice-full", "POST", "/api/shares", { project_id: "C" });
    const onB = await call(token, "POST", "/api/shares", { project_id: "B" });
    expect([onA.status, onC.status, onB.status]).toEqual([201, 201, 201]);
    expect((await call(token, "POST", "/api/shares", { project_id: "A" })).code).toBe("insufficient_scope");
    const listed = (await call(token, "GET", "/api/shares")).body.shares.map((s: { project_id: string }) => s.project_id).sort();
    expect(listed).toEqual(["A", "B"]);
    expect((await call(token, "DELETE", `/api/shares/${onC.body.id}`)).status).toBe(404);
    expect((await call(token, "DELETE", `/api/shares/${onA.body.id}`)).code).toBe("insufficient_scope");
    expect((await call(token, "DELETE", `/api/shares/${onB.body.id}`)).status).toBe(204);
  });

  it("give every other project the level of `others`, and manage owner-level actions", async () => {
    const { call, deviceLogin } = await setup();
    const { token } = await deviceLogin("alice", { others: "read", projects: [{ project_id: "C", access: "manage" }] });
    expect(names(await call(token, "GET", "/api/projects"))).toEqual(["A:viewer", "B:viewer", "C:owner"]);
    expect((await call(token, "POST", "/api/projects/A/dirs", { path: "x" })).code).toBe("insufficient_scope");
    expect((await call(token, "PATCH", "/api/projects/C", { name: "renamed" })).body.name).toBe("renamed");
    // The full-access default when approving without a scope.
    const full = await deviceLogin("alice");
    expect(full.scope).toBeNull();
    expect((await call(full.token, "GET", "/api/auth/api-keys")).status).toBe(200);
  });

  it("are checked when approving: valid shape, projects the user can open", async () => {
    const { deviceLogin } = await setup();
    const code = async (scope: unknown) => {
      const r = await deviceLogin("alice", scope);
      return r.approve.status === 204 ? 204 : r.approve.body.error.code;
    };
    expect(await code({ projects: [] })).toBe("bad_request"); // grants nothing
    expect(await code({ others: "all" })).toBe("bad_request");
    expect(await code({ projects: [{ project_id: "A", access: "admin" }] })).toBe("bad_request");
    expect(await code({ projects: [{ project_id: "A", access: "read" }, { project_id: "A", access: "write" }] })).toBe("bad_request");
    expect(await code({ projects: [{ project_id: "D", access: "read" }] })).toBe("not_found"); // bob's alone
    expect(await code({ projects: [{ project_id: "nope", access: "read" }] })).toBe("not_found");
    expect(await code({ others: "write" })).toBe(204);
  });

  it("pass from an API key to every session it creates", async () => {
    const { call } = await setup();
    const key = await call("alice-full", "POST", "/api/auth/api-keys", { name: "ci", scope: { projects: [{ project_id: "B", access: "write" }] } });
    expect(key.status).toBe(201);
    expect(key.body.scope.projects).toEqual([{ project_id: "B", access: "write", project_name: "pB", owner_username: "bob" }]);
    const login = await call(null, "POST", "/api/cli/login/api-key", { api_key: key.body.key, client_name: "ci-01" });
    expect(login.body.scope).toEqual(key.body.scope);
    expect(names(await call(login.body.token, "GET", "/api/projects"))).toEqual(["B:editor"]);
    // The account lists the scope of the key and of its session.
    expect((await call("alice-full", "GET", "/api/auth/api-keys")).body.api_keys[0].scope).toEqual(key.body.scope);
    const sessions = (await call("alice-full", "GET", "/api/auth/sessions")).body.sessions as { name: string; scope: unknown }[];
    expect(sessions.find((s) => s.name === "ci-01")!.scope).toEqual(key.body.scope);
    expect(sessions.find((s) => s.name === null)!.scope).toBeNull();
  });

  it("keep an admin's limited token out of the admin API and inside its projects", async () => {
    const { call, deviceLogin } = await setup();
    const { token } = await deviceLogin("root", { projects: [{ project_id: "D", access: "write" }] });
    expect((await call(token, "GET", "/api/admin/stats")).code).toBe("insufficient_scope");
    // Listed although root is no member of D, so clients that look projects up can find it.
    expect(names(await call(token, "GET", "/api/projects"))).toEqual(["D:editor"]);
    expect((await call(token, "GET", "/api/projects/D")).body.role).toBe("editor"); // admins act as owners, capped
    expect((await call(token, "GET", "/api/projects/A")).status).toBe(404);
    expect((await call("root-full", "GET", "/api/admin/stats")).status).toBe(200);
  });

  it("list upload links only to callers who can edit the project", async () => {
    const { exec, call, deviceLogin } = await setup();
    await exec("INSERT INTO project_members (project_id, user_id, role, created_at) VALUES ('A', 'bob', 'viewer', 1)");
    const inbox = await call("alice-full", "POST", "/api/shares", { project_id: "A", mode: "upload" });
    const link = await call("alice-full", "POST", "/api/shares", { project_id: "A" });
    const ids = async (token: string, query = "") =>
      (await call(token, "GET", `/api/shares${query}`)).body.shares.map((s: { id: string }) => s.id).sort();
    const { token: reader } = await deviceLogin("alice", { projects: [{ project_id: "A", access: "read" }] });
    // Its URL takes anonymous uploads: a read-only token or a viewer must not get it.
    expect(await ids(reader)).toEqual([link.body.id]);
    expect(await ids(reader, "?project_id=A")).toEqual([link.body.id]);
    expect(await ids("bob-full", "?project_id=A")).toEqual([link.body.id]);
    expect(await ids("alice-full", "?project_id=A")).toEqual([inbox.body.id, link.body.id].sort());
  });

  it("follow the user's current membership for shares", async () => {
    const { exec, call, deviceLogin } = await setup();
    const { token } = await deviceLogin("alice", { projects: [{ project_id: "B", access: "write" }] });
    const share = await call(token, "POST", "/api/shares", { project_id: "B" });
    expect(share.status).toBe(201);
    await exec("DELETE FROM project_members WHERE project_id = 'B' AND user_id = 'alice'");
    expect((await call(token, "GET", "/api/shares")).body.shares).toEqual([]);
    expect((await call(token, "DELETE", `/api/shares/${share.body.id}`)).status).toBe(404);
    // Demoted to viewer: still listed, no longer deleted.
    await exec("INSERT INTO project_members (project_id, user_id, role, created_at) VALUES ('B', 'alice', 'viewer', 1)");
    expect((await call(token, "GET", "/api/shares")).body.shares.length).toBe(1);
    expect((await call(token, "DELETE", `/api/shares/${share.body.id}`)).code).toBe("forbidden");
  });

  it("refuse an approval whose body cannot be read, instead of granting full access", async () => {
    const { call } = await setup();
    const start = await call(null, "POST", "/api/cli/login", {});
    const approve = (raw: string) => call("alice-full", "POST", `/api/cli/login/${start.body.user_code}/approve`, undefined, raw);
    for (const raw of ['{"scope": {"projects": [', "null", "[]", '"x"']) expect((await approve(raw)).code, raw).toBe("bad_request");
    const poll = await call(null, "POST", "/api/cli/login/poll", { device_code: start.body.device_code });
    expect(poll.code).toBe("authorization_pending");
    // No body at all, as older clients send it: full access.
    expect((await approve("")).status).toBe(204);
    expect((await call(null, "POST", "/api/cli/login/poll", { device_code: start.body.device_code })).body.scope).toBeNull();
  });

  it("grant nothing when the stored scope cannot be read", async () => {
    const { exec, call } = await setup();
    await exec(
      "INSERT INTO sessions (id, user_id, kind, created_at, expires_at, last_used_at, scope) VALUES (?, 'alice', 'cli', 1, ?, ?, '{broken')",
      await sha256Hex("broken"),
      Date.now() + 3_600_000,
      Date.now(),
    );
    expect((await call("broken", "GET", "/api/projects")).body.projects).toEqual([]);
    expect((await call("broken", "GET", "/api/projects/A")).status).toBe(404);
  });
});
