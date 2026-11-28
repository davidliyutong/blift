// Garbage collection. Runs from the Workers cron trigger (every 15 min) or a timer in Node,
// and on demand from the admin UI. Deleting projects and files only flags rows; the work of
// removing objects and rows happens here, a bounded amount per run:
//
// - S3: every call is a subrequest (Workers free plan: 50 per invocation), so object deletion
//   spends at most `budget` calls. DeleteObjects removes up to 1000 keys per call.
// - D1: every write statement touches at most WRITE_BATCH rows and runs on its own (no large
//   transaction), and a run writes at most `rows` rows. A big backlog (a project with a million
//   files) therefore drains over several runs instead of locking the database for one long write.
import { all, chunks, now, one, placeholders, run } from "../db";
import type { Bindings } from "../env";
import { pool } from "../lib/http";
import { day } from "./stats";
import { getSettings } from "./settings";
import { parseScrub, scrubStep } from "./scrub";
import { mayDeleteObjects, releaseStorageProjects, storageFor, type StorageRow } from "./storage";
import { drainDeletedDirs } from "./tree";

/** Rows per write statement. */
export const WRITE_BATCH = 100;

export type GcOptions = {
  /** Max S3 requests for this run (default GC_BUDGET). */
  budget?: number;
  /** Max rows written to the database in this run (default GC_ROWS). */
  rows?: number;
  /** Recompute usage counters from the blobs table (heavier; daily is plenty). */
  reconcile?: boolean;
};

export async function runGc(env: Bindings, opts: GcOptions = {}) {
  const db = env.DB;
  const t = now();
  const s = await getSettings(db);
  let budget = opts.budget ?? (Number(env.GC_BUDGET) || 40);
  let rows = opts.rows ?? (Number(env.GC_ROWS) || 5000);
  const result = {
    stale_uploads: 0,
    blobs_released: 0,
    dirs_drained: 0,
    objects_deleted: 0,
    uploads_aborted: 0,
    projects_purged: 0,
    sessions_expired: 0,
    shares_expired: 0,
    storages_purged: 0,
    scrub_requests: 0,
    errors: 0,
    /** The row budget ran out: more work is waiting for the next run. */
    more: false,
    reconciled: false,
  };

  const total = rows;
  /**
   * Repeats a write that affects at most WRITE_BATCH rows (`… IN (SELECT … LIMIT 100)`) until it
   * finds nothing more, `limit` rows are written or the run's budget is spent.
   */
  const drain = async (limit: number, sql: string, ...args: unknown[]) => {
    let done = 0;
    while (done < limit && rows > 0) {
      const n = await run(db, sql, ...args);
      done += n;
      rows -= n;
      if (n < WRITE_BATCH) return done;
    }
    result.more = true;
    return done;
  };
  /** Runs `sql` for ids, ≤ 90 per statement (D1: ≤ 100 bound parameters). */
  const eachChunk = async (ids: string[], sql: (ph: string) => string, ...before: unknown[]) => {
    for (const part of chunks(ids, 90)) rows -= await run(db, sql(placeholders(part.length)), ...before, ...part);
  };
  // Each kind of work gets a share of the budget, so a huge backlog of one kind (a project with a
  // million files) cannot starve the others; object removal gets what is left.
  const share = (f: number) => Math.ceil(total * f);

  // 1. Uploads that were started but never completed.
  result.stale_uploads = await drain(
    share(0.1),
    `UPDATE blobs SET status = 'deleted', updated_at = ?
     WHERE id IN (SELECT id FROM blobs WHERE status = 'pending' AND created_at < ? LIMIT ${WRITE_BATCH})`,
    t,
    t - s.gc.pending_upload_ttl_hours * 3_600_000,
  );

  // Only `deleting` is final; everything else about a backend is read again where it matters.
  const storages = await all<Pick<StorageRow, "id" | "status">>(db, "SELECT id, status FROM storages ORDER BY created_at");

  // 1b. Backends being deleted: delete their projects as their owners would, ≤ 90 at a time.
  for (const st of storages.filter((x) => x.status === "deleting")) {
    for (;;) {
      if (rows <= 0) {
        result.more = true;
        break;
      }
      const n = await releaseStorageProjects(db, st.id, 90);
      rows -= n * 2;
      if (n < 90) break;
    }
  }

  // 2. Deleted projects (only flagged by the API): release their files, shares and members.
  let releaseLeft = share(0.4);
  for (const p of await all<{ id: string }>(db, "SELECT id FROM projects WHERE status = 'deleting' LIMIT 20")) {
    for (const sql of [
      `UPDATE blobs SET status = 'deleted', updated_at = ${t}
       WHERE id IN (SELECT id FROM blobs WHERE project_id = ? AND status != 'deleted' LIMIT ${WRITE_BATCH})`,
      `DELETE FROM shares WHERE id IN (SELECT id FROM shares WHERE project_id = ? LIMIT ${WRITE_BATCH})`,
      `DELETE FROM project_members WHERE rowid IN (SELECT rowid FROM project_members WHERE project_id = ? LIMIT ${WRITE_BATCH})`,
    ]) {
      if (releaseLeft <= 0) break;
      const n = await drain(releaseLeft, sql, p.id);
      releaseLeft -= n;
      if (sql.startsWith("UPDATE")) result.blobs_released += n;
    }
  }

  // 2b. Deleted directories: release what they held, remove the rows of empty ones.
  result.dirs_drained = await drainDeletedDirs(db, Math.min(rows, share(0.3)));
  rows -= result.dirs_drained;
  if (result.dirs_drained >= share(0.3)) result.more = true;

  // 3. Expired credentials / links and old stats.
  const expire = share(0.1);
  result.sessions_expired = await drain(expire, `DELETE FROM sessions WHERE id IN (SELECT id FROM sessions WHERE expires_at < ? LIMIT ${WRITE_BATCH})`, t);
  await drain(expire, `DELETE FROM cli_logins WHERE id IN (SELECT id FROM cli_logins WHERE expires_at < ? LIMIT ${WRITE_BATCH})`, t - 86_400_000);
  result.shares_expired = await drain(
    expire,
    `DELETE FROM shares WHERE id IN (SELECT id FROM shares WHERE expires_at IS NOT NULL AND expires_at < ? LIMIT ${WRITE_BATCH})`,
    t - 7 * 86_400_000,
  );
  await drain(
    expire,
    `DELETE FROM api_keys WHERE id IN (SELECT id FROM api_keys WHERE expires_at IS NOT NULL AND expires_at < ? LIMIT ${WRITE_BATCH})`,
    t - 7 * 86_400_000,
  );
  await drain(
    expire,
    `DELETE FROM stats_daily WHERE rowid IN (SELECT rowid FROM stats_daily WHERE day < ? LIMIT ${WRITE_BATCH})`,
    day(t - 400 * 86_400_000),
  );

  // 4. Remove objects of deleted blobs, then their rows; oldest first, one storage at a time
  //    (index blobs_gc). A storage that cannot be reached is skipped and costs nothing: its rows
  //    wait without holding up the others. A disabled storage is not called at all; one being
  //    deleted with keep_objects only loses its rows. The state is read here, not at the start of
  //    the run, and again before every request that deletes objects (mayDeleteObjects).
  for (const { id: storageId } of storages) {
    if (rows <= 0) break;
    const st = await one<Pick<StorageRow, "status" | "keep_objects">>(db, "SELECT status, keep_objects FROM storages WHERE id = ?", storageId);
    if (!st || st.status === "disabled") continue;
    if (st.status === "deleting" && st.keep_objects) {
      // Checked by every statement: switching back to objects=delete stops it.
      await drain(
        rows,
        `DELETE FROM blobs WHERE id IN (SELECT id FROM blobs WHERE status = 'deleted' AND storage_id = ? LIMIT ${WRITE_BATCH})
           AND EXISTS (SELECT 1 FROM storages WHERE id = ? AND status = 'deleting' AND keep_objects = 1)`,
        storageId,
        storageId,
      );
      continue;
    }
    if (budget <= 0) continue;
    const want = Math.min(rows, 5000);
    const group = await all<{ id: string; object_key: string; upload_id: string | null }>(
      db,
      "SELECT id, object_key, upload_id FROM blobs WHERE status = 'deleted' AND storage_id = ? ORDER BY updated_at LIMIT ?",
      storageId,
      want,
    );
    if (group.length === 0) continue;
    if (group.length === want) result.more = true;
    let s3, row: StorageRow;
    try {
      ({ s3, row } = await storageFor(env, storageId, { any: true }));
    } catch (e) {
      console.error(`gc: storage ${storageId}:`, e);
      result.errors++;
      continue;
    }
    const purged: string[] = [];
    // Keys the storage refused go behind the rest of its queue.
    const retry: string[] = [];
    // Abort unfinished multipart uploads (one request each, 6 in parallel).
    const multipart = group.filter((b) => b.upload_id).slice(0, budget);
    if (multipart.length && !(await mayDeleteObjects(db, row))) continue;
    budget -= multipart.length;
    const aborted = new Set<string>();
    await pool(multipart, 6, async (b) => {
      try {
        await s3.abortMultipart(b.object_key, b.upload_id!);
        aborted.add(b.id);
        result.uploads_aborted++;
      } catch (e) {
        console.error(`gc: abort ${b.object_key}:`, e);
        result.errors++;
        retry.push(b.id);
      }
    });
    // Delete objects in batches of 1000 keys.
    for (const batch of chunks(group.filter((b) => !b.upload_id || aborted.has(b.id)), 1000)) {
      if (budget <= 0 || !(await mayDeleteObjects(db, row))) break;
      budget--;
      try {
        const failed = new Set(await s3.deleteMany(batch.map((b) => b.object_key)));
        for (const b of batch) (failed.has(b.object_key) ? retry : purged).push(b.id);
        result.objects_deleted += batch.length - failed.size;
        result.errors += failed.size;
      } catch (e) {
        console.error(`gc: delete objects in ${storageId}:`, e);
        result.errors++;
      }
    }
    await eachChunk(purged, (ph) => `DELETE FROM blobs WHERE id IN (${ph})`);
    await eachChunk(retry, (ph) => `UPDATE blobs SET updated_at = ? WHERE id IN (${ph})`, t);
  }

  // 5. Deleted projects with nothing left.
  result.projects_purged = await drain(
    Infinity,
    `DELETE FROM projects WHERE id IN (
       SELECT id FROM projects p WHERE status = 'deleting'
         AND NOT EXISTS (SELECT 1 FROM blobs b WHERE b.project_id = p.id)
         AND NOT EXISTS (SELECT 1 FROM shares s WHERE s.project_id = p.id)
         AND NOT EXISTS (SELECT 1 FROM project_members m WHERE m.project_id = p.id)
       LIMIT ${WRITE_BATCH})`,
  );

  // 5b. Deleted backends with nothing left.
  for (const st of storages.filter((x) => x.status === "deleting")) {
    result.storages_purged += await run(
      db,
      `DELETE FROM storages WHERE id = ? AND status = 'deleting'
         AND NOT EXISTS (SELECT 1 FROM projects WHERE storage_id = ?)
         AND NOT EXISTS (SELECT 1 FROM blobs WHERE storage_id = ?)`,
      st.id,
      st.id,
      st.id,
    );
  }

  // 5c. Running scrubs get what is left of the S3 budget, ≤ 10 listing pages per run. Read again:
  //     a scrub may have been canceled or advanced while the steps above ran.
  const scrubbing = await all<Pick<StorageRow, "id" | "prefix" | "scrub">>(
    db,
    "SELECT id, prefix, scrub FROM storages WHERE status != 'deleting' AND scrub IS NOT NULL ORDER BY created_at",
  );
  for (const st of scrubbing.filter((x) => parseScrub(x.scrub)?.status === "running")) {
    const pages = Math.min(budget, 10);
    if (pages <= 0) break;
    const used = await scrubStep(env, st, pages);
    budget -= used;
    result.scrub_requests += used;
  }

  // 6. Usage counters are maintained incrementally; recompute them to heal any drift. A user's
  //    usage counts every active project, including those of a deleting backend that GC has not
  //    flagged yet: flagging one releases its usage (deleteProjectStmts), exactly once.
  if (opts.reconcile) {
    await db.batch([
      db.prepare(
        `UPDATE projects SET
           used_bytes = (SELECT COALESCE(SUM(size), 0) FROM blobs WHERE project_id = projects.id AND status = 'active'),
           blob_count = (SELECT COUNT(*) FROM blobs WHERE project_id = projects.id AND status = 'active' AND kind = 'file')
         WHERE status = 'active'`,
      ),
      db.prepare(
        "UPDATE users SET used_bytes = (SELECT COALESCE(SUM(used_bytes), 0) FROM projects WHERE owner_id = users.id AND status = 'active')",
      ),
    ]);
    result.reconciled = true;
  }
  return result;
}

/** Reconcile once a day (first scheduled run after 03:00 UTC). */
export const isReconcileTime = (t = new Date()) => t.getUTCHours() === 3 && t.getUTCMinutes() < 15;
