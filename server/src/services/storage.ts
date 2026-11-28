import { all, one, type DB } from "../db";
import type { Bindings } from "../env";
import { decrypt } from "../lib/crypto";
import { notConfigured, storageDisabled } from "../lib/errors";
import { S3 } from "../lib/s3";
import { deleteProjectStmts } from "./projects";

/** 'disabled': its projects are temporarily unavailable. 'deleting': its projects are gone (GC). */
export type StorageStatus = "active" | "disabled" | "deleting";

export type StorageRow = {
  id: string;
  name: string;
  provider: string;
  endpoint: string;
  /** S3 signing region ("auto", "us-east-1"). */
  region: string;
  bucket: string;
  access_key_id: string;
  secret_access_key: string; // encrypted
  path_style: number;
  prefix: string;
  /** Display label for users ("Singapore"); "" when not set. */
  location: string;
  is_default: number;
  status: StorageStatus;
  /** While deleting: drop the rows without deleting the objects. */
  keep_objects: number;
  /** JSON state of the last scrub (services/scrub.ts); written without touching updated_at. */
  scrub: string | null;
  created_at: number;
  updated_at: number;
};

/** The columns an S3 client is built from. */
const CONFIG = ["endpoint", "region", "bucket", "access_key_id", "secret_access_key", "path_style"] as const;
const configOf = (row: Pick<StorageRow, (typeof CONFIG)[number]>) => CONFIG.map((k) => row[k]).join("\n");

// Per-isolate cache of decrypted clients, keyed by everything the client is built from (two edits
// within one millisecond share an updated_at).
const cache = new Map<string, { config: string; s3: S3; row: StorageRow }>();

/**
 * The S3 client of a backend. Only an active backend serves requests; GC, scrubs and the admin's
 * own calls pass `any` to reach a disabled or deleting one.
 */
export async function storageFor(env: Bindings, id: string, opts: { any?: boolean } = {}): Promise<{ s3: S3; row: StorageRow }> {
  const row = await one<StorageRow>(env.DB, "SELECT * FROM storages WHERE id = ?", id);
  if (!row) throw notConfigured(`storage backend ${id} not found`);
  if (row.status !== "active" && !opts.any) throw storageDisabled();
  const config = configOf(row);
  const hit = cache.get(id);
  if (hit && hit.config === config) return { s3: hit.s3, row };
  const s3 = new S3({
    endpoint: row.endpoint,
    region: row.region,
    bucket: row.bucket,
    accessKeyId: row.access_key_id,
    secretAccessKey: await decrypt(env.APP_SECRET, row.secret_access_key),
    pathStyle: !!row.path_style,
  });
  cache.set(id, { config, s3, row });
  return { s3, row };
}

/**
 * Whether GC may still delete objects with a client built from `row`: the backend is not disabled,
 * not being deleted with objects=keep, and configured as it was. GC reads it right before every
 * request that deletes something: an admin can disable a backend to move it, or switch a deletion
 * to objects=keep, while a run is under way.
 */
export async function mayDeleteObjects(db: DB, row: StorageRow): Promise<boolean> {
  const cur = await one<StorageRow>(db, `SELECT status, keep_objects, ${CONFIG.join(", ")} FROM storages WHERE id = ?`, row.id);
  return !!cur && cur.status !== "disabled" && !(cur.status === "deleting" && cur.keep_objects) && configOf(cur) === configOf(row);
}

export const objectKey = (storage: Pick<StorageRow, "prefix">, projectId: string, blobId: string) =>
  `${storage.prefix}${projectId}/${blobId}`;

/** Whether any project or file (in any state) still refers to the backend. */
export async function storageInUse(db: DB, id: string): Promise<boolean> {
  return !!(
    (await one(db, "SELECT 1 AS x FROM projects WHERE storage_id = ? LIMIT 1", id)) ||
    (await one(db, "SELECT 1 AS x FROM blobs WHERE storage_id = ? LIMIT 1", id))
  );
}

/**
 * Deletes up to `limit` active projects of a deleting backend, as their owners would: flagged,
 * usage released, the rest left to GC. Returns how many it read (a concurrent run may have
 * flagged some of them first; their usage is released once all the same).
 */
export async function releaseStorageProjects(db: DB, storageId: string, limit: number): Promise<number> {
  const ps = await all<{ id: string }>(db, "SELECT id FROM projects WHERE storage_id = ? AND status = 'active' LIMIT ?", storageId, limit);
  if (ps.length) await db.batch(ps.flatMap((p) => deleteProjectStmts(db, p)));
  return ps.length;
}
