// Storage backend lifecycle under concurrency: each test lets a request or a GC run read what it
// needs, then changes the database (as a concurrent request would) right before it acts.
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app";
import { all, one, type DB, type Stmt } from "../src/db";
import { migrate } from "../src/db/migrations";
import { NodeD1 } from "../src/db/node-sqlite";
import { encrypt, sha256Hex } from "../src/lib/crypto";
import { runGc } from "../src/services/gc";
import { deleteProjectStmts } from "../src/services/projects";
import { newScrub } from "../src/services/scrub";

const SECRET = "test-secret-0123456789abcdef0123456789";
const TOKEN = "admin-token";

/** The database as the code sees it; `before(pattern, fn)` runs `fn` once, right before the first statement matching `pattern`. */
function hooked(db: NodeD1) {
  const hooks: { pattern: RegExp; fn: () => Promise<unknown> }[] = [];
  const fire = async (sql: string) => {
    const i = hooks.findIndex((h) => h.pattern.test(sql));
    if (i >= 0) await hooks.splice(i, 1)[0].fn();
  };
  type Wrapped = Stmt & { sql: string; inner: Stmt };
  const wrap = (sql: string, inner: Stmt): Wrapped => ({
    sql,
    inner,
    bind: (...v: unknown[]) => wrap(sql, inner.bind(...v)),
    first: (async () => (await fire(sql), inner.first())) as Stmt["first"],
    all: (async () => (await fire(sql), inner.all())) as Stmt["all"],
    run: async () => (await fire(sql), inner.run()),
  });
  const wrapped: DB = {
    prepare: (sql) => wrap(sql, db.prepare(sql)),
    batch: async (stmts) => {
      for (const s of stmts) await fire((s as Wrapped).sql);
      return db.batch(stmts.map((s) => (s as Wrapped).inner));
    },
  };
  const before = (pattern: RegExp, fn: () => Promise<unknown>) => hooks.push({ pattern, fn });
  return { wrapped, before, pending: () => hooks.length };
}

/** An admin, storage `s` (active, unused) and, with `files`, a project `p` on it holding them. */
async function setup(o: { files?: [id: string, size: number, status: string][]; storage?: Record<string, unknown> } = {}) {
  const db = new NodeD1(":memory:");
  await migrate(db);
  const exec = (sql: string, ...v: unknown[]) => db.prepare(sql).bind(...v).run();
  const st: Record<string, unknown> = { status: "active", keep_objects: 0, prefix: "pre/", scrub: null, ...o.storage };
  await exec(
    `INSERT INTO storages (id, name, provider, endpoint, region, bucket, access_key_id, secret_access_key, prefix, is_default, status, keep_objects, scrub, created_at, updated_at)
     VALUES ('s', 's', 'other', 'http://old.test:9000', 'us-east-1', 'files', 'AK', ?, ?, 1, ?, ?, ?, 1, 1)`,
    await encrypt(SECRET, "SK"),
    st.prefix,
    st.status,
    st.keep_objects,
    st.scrub,
  );
  await exec("INSERT INTO users (id, username, role, used_bytes, created_at) VALUES ('u', 'admin', 'admin', 0, 1)");
  await exec("INSERT INTO sessions (id, user_id, kind, created_at, expires_at, last_used_at) VALUES (?, 'u', 'web', 1, ?, ?)", await sha256Hex(TOKEN), Date.now() + 3_600_000, Date.now());
  if (o.files) {
    const used = o.files.filter(([, , s]) => s === "active").reduce((n, [, size]) => n + size, 0);
    await exec("INSERT INTO projects (id, name, owner_id, storage_id, used_bytes, created_at, updated_at) VALUES ('p', 'p', 'u', 's', ?, 1, 1)", used);
    await exec("UPDATE users SET used_bytes = ? WHERE id = 'u'", used);
    for (const [id, size, status] of o.files)
      await exec(
        "INSERT INTO blobs (id, project_id, storage_id, object_key, name, size, content_type, status, created_at, updated_at) VALUES (?, 'p', 's', ?, ?, ?, 'x', ?, 1, 1)",
        id,
        `pre/p/${id}`,
        id,
        size,
        status,
      );
  }
  const h = hooked(db);
  const env = { DB: h.wrapped, APP_SECRET: SECRET, PUBLIC_URL: "https://files.example.com" };
  const app = createApp();
  const ctx = { waitUntil: () => {}, passThroughOnException: () => {}, props: {} };
  const api = async (method: string, path: string, body?: unknown) => {
    const res = await app.fetch(
      new Request(`https://files.example.com${path}`, {
        method,
        headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
      env,
      ctx as never,
    );
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  };
  const storage = () => one<{ status: string; keep_objects: number; endpoint: string; prefix: string; scrub: string | null }>(db, "SELECT * FROM storages WHERE id = 's'");
  const count = async (sql: string) => (await one<{ n: number }>(db, sql))!.n;
  const usedBytes = async () => (await one<{ used_bytes: number }>(db, "SELECT used_bytes FROM users WHERE id = 'u'"))!.used_bytes;
  return { db, exec, env: env as unknown as Parameters<typeof runGc>[0], api, before: h.before, pending: h.pending, storage, count, usedBytes };
}

/** Records the requests sent to S3 and answers them as an empty, healthy bucket would. */
function fakeS3Fetch() {
  const calls: { method: string; url: string }[] = [];
  vi.stubGlobal("fetch", async (input: Request) => {
    calls.push({ method: input.method, url: input.url });
    return new Response(input.url.includes("delete=") ? "<DeleteResult></DeleteResult>" : "", { status: 200 });
  });
  return calls;
}

afterEach(() => vi.unstubAllGlobals());

const DELETED_GROUP = /SELECT id, object_key, upload_id FROM blobs WHERE status = 'deleted'/;

describe("gc and a backend that changes during the run", () => {
  it("deletes no object once objects=keep is set", async () => {
    const t = await setup({ files: [["b1", 4, "deleted"], ["b2", 5, "deleted"]], storage: { status: "deleting" } });
    const calls = fakeS3Fetch();
    // The run has decided to delete objects and read its group when the admin switches to keep.
    t.before(DELETED_GROUP, () => t.exec("UPDATE storages SET keep_objects = 1 WHERE id = 's'"));
    await runGc(t.env);
    expect(t.pending()).toBe(0);
    expect(calls).toEqual([]);
    expect(await t.count("SELECT COUNT(*) AS n FROM blobs")).toBe(2);
    // The next run drops the rows without calling the backend, then the backend itself.
    await runGc(t.env);
    expect(calls).toEqual([]);
    expect(await t.count("SELECT COUNT(*) AS n FROM blobs")).toBe(0);
    expect(await t.storage()).toBeNull();
  });

  it("sends nothing to a backend disabled and moved meanwhile, and deletes at the new place once enabled", async () => {
    const t = await setup({ files: [["b1", 4, "deleted"], ["b2", 5, "active"]] });
    const calls = fakeS3Fetch();
    t.before(DELETED_GROUP, () => t.exec("UPDATE storages SET status = 'disabled', endpoint = 'http://new.test:9000' WHERE id = 's'"));
    await runGc(t.env);
    expect(calls).toEqual([]);
    await t.exec("UPDATE storages SET status = 'active' WHERE id = 's'");
    await runGc(t.env);
    expect(calls.map((c) => [c.method, new URL(c.url).host])).toEqual([["POST", "new.test:9000"]]);
    expect(await t.count("SELECT COUNT(*) AS n FROM blobs")).toBe(1);
  });

  it("stops when the backend is edited between loading its client and deleting", async () => {
    const t = await setup({ files: [["b1", 4, "deleted"]] });
    const calls = fakeS3Fetch();
    // Disabled, moved and enabled again in the meantime: the client GC built points at the old place.
    t.before(/SELECT status, keep_objects, endpoint/, () => t.exec("UPDATE storages SET endpoint = 'http://new.test:9000' WHERE id = 's'"));
    await runGc(t.env);
    expect(calls).toEqual([]);
    expect(await t.count("SELECT COUNT(*) AS n FROM blobs")).toBe(1);
  });
});

describe("storage admin requests racing each other", () => {
  it("an edit read before a DELETE cannot bring the backend back", async () => {
    const t = await setup({ files: [["b1", 4, "active"]] });
    t.before(/UPDATE storages SET name = /, () => t.exec("UPDATE storages SET status = 'deleting', is_default = 0 WHERE id = 's'"));
    const res = await t.api("PATCH", "/api/admin/storages/s", { location: "Lab" });
    expect([res.status, res.body.error.code]).toEqual([409, "conflict"]);
    expect((await t.storage())!.status).toBe("deleting");
  });

  it("an edit that needs an unused backend fails when a project arrives meanwhile", async () => {
    const t = await setup();
    t.before(/UPDATE storages SET name = /, () =>
      t.exec("INSERT INTO projects (id, name, owner_id, storage_id, created_at, updated_at) VALUES ('p', 'p', 'u', 's', 1, 1)"),
    );
    const res = await t.api("PATCH", "/api/admin/storages/s", { prefix: "new" });
    expect([res.status, res.body.error.code]).toEqual([409, "storage_in_use"]);
    expect((await t.storage())!.prefix).toBe("pre/");
  });

  it("a new project and the removal of the unused backend do not both succeed", async () => {
    // The project is read against an active backend that is removed before the insert.
    const t = await setup();
    t.before(/INSERT INTO projects/, () => t.exec("DELETE FROM storages WHERE id = 's'"));
    const res = await t.api("POST", "/api/projects", { name: "x" });
    expect([res.status, res.body.error.code]).toEqual([503, "not_configured"]);
    expect(await t.count("SELECT COUNT(*) AS n FROM projects")).toBe(0);
    expect(await t.count("SELECT COUNT(*) AS n FROM project_members")).toBe(0);

    // The backend is found unused, and a project is created before it is removed.
    const t2 = await setup();
    t2.before(/DELETE FROM storages WHERE id = \?1/, () =>
      t2.exec("INSERT INTO projects (id, name, owner_id, storage_id, created_at, updated_at) VALUES ('p', 'p', 'u', 's', 1, 1)"),
    );
    const del = await t2.api("DELETE", "/api/admin/storages/s");
    expect([del.status, del.body.error.code]).toEqual([409, "storage_in_use"]);
    expect((await t2.storage())!.status).toBe("active");
  });

  it("a project created against a backend disabled meanwhile is refused", async () => {
    const t = await setup();
    t.before(/INSERT INTO projects/, () => t.exec("UPDATE storages SET status = 'disabled' WHERE id = 's'"));
    const res = await t.api("POST", "/api/projects", { name: "x", storage_id: "s" });
    expect([res.status, res.body.error.code]).toEqual([503, "storage_disabled"]);
    expect(await t.count("SELECT COUNT(*) AS n FROM projects")).toBe(0);
  });

  it("changing the prefix clears the last scrub", async () => {
    const done = { ...newScrub(), status: "done", orphaned: 1, issues: [{ kind: "orphaned", key: "pre/x", object_size: 1 }] };
    const t = await setup({ storage: { scrub: JSON.stringify(done) } });
    const res = await t.api("PATCH", "/api/admin/storages/s", { prefix: "new" });
    expect([res.status, res.body.prefix, res.body.scrub]).toEqual([200, "new/", null]);
    // A running one stops: GC's next save of it finds nothing to update.
    const t2 = await setup({ storage: { scrub: JSON.stringify(newScrub()) } });
    expect((await t2.api("PATCH", "/api/admin/storages/s", { prefix: "new" })).body.scrub).toBeNull();
  });

  it("a cancel answers with the state it left, even when a page was saved meanwhile", async () => {
    const t = await setup({ storage: { scrub: JSON.stringify(newScrub()) } });
    const page = JSON.stringify({ ...newScrub(), objects: 1000, cursor: "pre/k" });
    // GC saves a page right before the cancel is written.
    t.before(/UPDATE storages SET scrub = /, () => t.exec("UPDATE storages SET scrub = ? WHERE id = 's'", page));
    const res = await t.api("DELETE", "/api/admin/storages/s/scrub");
    expect([res.status, res.body.scrub.status, res.body.scrub.objects]).toEqual([200, "canceled", 1000]);
  });
});

describe("usage of deleted projects", () => {
  it("is released once when two requests delete the same project", async () => {
    const t = await setup({ files: [["b1", 4, "active"]] });
    await t.exec("INSERT INTO projects (id, name, owner_id, storage_id, used_bytes, created_at, updated_at) VALUES ('q', 'q', 'u', 's', 6, 1, 1)");
    await t.exec("UPDATE users SET used_bytes = 10 WHERE id = 'u'");
    // Both read the project while it was active.
    const a = deleteProjectStmts(t.db, { id: "q" });
    const b = deleteProjectStmts(t.db, { id: "q" });
    await t.db.batch(a);
    await t.db.batch(b);
    expect(await t.usedBytes()).toBe(4);
  });

  it("is released once across GC runs when reconciling before a deleting backend's projects are flagged", async () => {
    const t = await setup({ files: [["b1", 4, "active"]] });
    await t.exec(
      "INSERT INTO storages (id, name, provider, endpoint, region, bucket, access_key_id, secret_access_key, status, keep_objects, created_at, updated_at) VALUES ('gone', 'gone', 'other', 'http://x', 'r', 'b', 'k', 'x', 'deleting', 1, 2, 2)",
    );
    await t.exec("INSERT INTO projects (id, name, owner_id, storage_id, used_bytes, created_at, updated_at) VALUES ('q', 'q', 'u', 'gone', 6, 1, 1)");
    await t.exec("INSERT INTO blobs (id, project_id, storage_id, object_key, name, size, content_type, status, created_at, updated_at) VALUES ('c1', 'q', 'gone', 'k', 'c1', 6, 'x', 'active', 1, 1)");
    await t.exec("UPDATE users SET used_bytes = 10 WHERE id = 'u'");
    await runGc(t.env, { rows: 0, reconcile: true }); // no budget to flag 'q' this time
    expect(await t.count("SELECT COUNT(*) AS n FROM projects WHERE id = 'q' AND status = 'active'")).toBe(1);
    await runGc(t.env);
    expect(await t.count("SELECT COUNT(*) AS n FROM projects WHERE id = 'q' AND status = 'active'")).toBe(0);
    expect(await t.usedBytes()).toBe(4);
    await runGc(t.env, { reconcile: true });
    expect(await t.usedBytes()).toBe(4);
  });
});

// Keep the helpers honest: the hook runs before the statement, not after.
describe("hooked database", () => {
  it("runs a hook once, before the matching statement", async () => {
    const t = await setup();
    t.before(/SELECT name FROM storages/, () => t.exec("UPDATE storages SET name = 'changed'"));
    expect(await all(t.env.DB, "SELECT name FROM storages")).toEqual([{ name: "changed" }]);
    expect(t.pending()).toBe(0);
  });
});
