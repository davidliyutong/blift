import { Hono } from "hono";
import { getCookie, setCookie } from "hono/cookie";
import type { JWTPayload } from "jose";
import { isSecure, requireUser } from "../auth";
import { all, now, one, run } from "../db";
import type { AppEnv, Ctx, UserRow } from "../env";
import { hashPassword, verifyPassword } from "../lib/crypto";
import { ApiError, badRequest, forbidden, notFound, storageDisabled } from "../lib/errors";
import { body, int, isLinkPreview, publicOrigin, str, wantsPage } from "../lib/http";
import { newId, newShareToken } from "../lib/ids";
import { signJwt, verifyJwt } from "../lib/jwt";
import { contentDisposition } from "../lib/s3";
import { BLOB_SELECT, listBlobs, loadProject, RANK, type BlobKind, type BlobRow, type MemberRole } from "../services/projects";
import { callerScope, insufficientScope, scopeRank } from "../services/scope";
import { addStats } from "../services/stats";
import { storageFor } from "../services/storage";
import { chainOf, chainsOf, dirInfo, findPath, requireDir, splitPath, subtreeFiles } from "../services/tree";
import { userRef } from "../services/users";
import { DOWNLOAD_TTL } from "./blobs";
import { abortUpload, finishUpload, partUrls, startUpload, UPLOAD_TTL, uploadRequest } from "./uploads";

type ShareRow = {
  id: string;
  token: string;
  /** 'upload' = an inbox: anonymous uploads into the project, nothing to download. */
  mode: "download" | "upload";
  project_id: string;
  blob_id: string | null;
  creator_id: string;
  password_hash: string | null;
  expires_at: number | null;
  max_downloads: number | null;
  download_count: number;
  max_uploads: number | null;
  max_upload_bytes: number | null;
  upload_count: number;
  upload_bytes: number;
  view_count: number;
  created_at: number;
  project_name: string;
  project_description: string;
  project_storage_id: string;
  storage_status: string;
  owner_id: string;
  owner_status: string | null;
  project_blob_count: number;
  project_used_bytes: number;
  blob_name: string | null;
  blob_size: number | null;
  blob_kind: BlobKind | null;
  blob_parent_id: string | null;
  creator_username: string | null;
  creator_display_name: string | null;
  /** Management queries only (SHARE_LIST_SELECT): the caller's role in the share's project. */
  caller_role?: MemberRole | null;
};

const SHARE_COLUMNS = `s.*, p.name AS project_name, p.description AS project_description, p.storage_id AS project_storage_id, st.status AS storage_status,
         p.owner_id, p.blob_count AS project_blob_count, p.used_bytes AS project_used_bytes, o.status AS owner_status,
         b.name AS blob_name, b.size AS blob_size, b.kind AS blob_kind, b.parent_id AS blob_parent_id,
         u.username AS creator_username, u.display_name AS creator_display_name`;

/** Plus the caller's role in each share's project; bind the caller's user id first. */
const SHARE_LIST_SELECT = `
  SELECT ${SHARE_COLUMNS},
         (SELECT m.role FROM project_members m WHERE m.project_id = s.project_id AND m.user_id = ?) AS caller_role
  FROM shares s
  JOIN projects p ON p.id = s.project_id AND p.status = 'active'
  JOIN storages st ON st.id = p.storage_id AND st.status != 'deleting'
  LEFT JOIN users o ON o.id = p.owner_id
  LEFT JOIN blobs b ON b.id = s.blob_id
  LEFT JOIN users u ON u.id = s.creator_id`;

const SHARE_SELECT = `
  SELECT ${SHARE_COLUMNS}
  FROM shares s
  JOIN projects p ON p.id = s.project_id AND p.status = 'active'
  JOIN storages st ON st.id = p.storage_id AND st.status != 'deleting'
  LEFT JOIN users o ON o.id = p.owner_id
  LEFT JOIN blobs b ON b.id = s.blob_id
  LEFT JOIN users u ON u.id = s.creator_id`;

/**
 * A file's direct link (/s/<token>/<path>): `wget <link>` saves it under its own name. `path` is
 * the file's name for a single-file share, else its path below the shared directory or project.
 */
export const directLink = (origin: string, token: string, path: string) =>
  `${origin}/s/${token}/${path.split("/").map(encodeURIComponent).join("/")}`;

const isFileShare = (s: ShareRow) => s.blob_kind === "file";
/** The directory a share covers: '' = the project's root. Not for single-file shares. */
const shareRoot = (s: ShareRow) => s.blob_id ?? "";

/** API shape; `blob_path` needs the directories above each shared blob. */
async function toShares(c: Ctx, rows: ShareRow[]) {
  const chains = await chainsOf(c.env.DB, rows.map((s) => s.blob_parent_id ?? ""));
  const path = (s: ShareRow) => [...(chains.get(s.blob_parent_id ?? "") ?? []).map((d) => d.name), s.blob_name].join("/");
  return rows.map((s) => ({ ...toShare(c, s), blob_path: s.blob_id ? path(s) : null }));
}

const toShare = (c: Ctx, s: ShareRow) => ({
  id: s.id,
  token: s.token,
  url: `${publicOrigin(c)}/s/${s.token}`,
  mode: s.mode,
  project_id: s.project_id,
  project_name: s.project_name,
  blob_id: s.blob_id,
  blob_name: s.blob_name,
  blob_kind: s.blob_kind,
  download_url: isFileShare(s) && s.mode === "download" ? directLink(publicOrigin(c), s.token, s.blob_name!) : null,
  has_password: !!s.password_hash,
  expires_at: s.expires_at,
  max_downloads: s.max_downloads,
  download_count: s.download_count,
  max_uploads: s.max_uploads,
  max_upload_bytes: s.max_upload_bytes,
  upload_count: s.upload_count,
  upload_bytes: s.upload_bytes,
  view_count: s.view_count,
  creator: userRef(s.creator_id, s.creator_username, s.creator_display_name),
  created_at: s.created_at,
});

// ---- Management (/api/shares)

export const shares = new Hono<AppEnv>();

/**
 * What the caller may do in a share's project, as a role rank (0 = nothing): their current role
 * there (admins act as owners), capped by their token's scope.
 */
const shareRank = (c: Ctx, u: UserRow, s: ShareRow) =>
  Math.min(u.role === "admin" || s.owner_id === u.id ? 3 : s.caller_role ? RANK[s.caller_role] : 0, scopeRank(callerScope(c), s.project_id));

// An upload link's URL lets anyone add files, so it is only listed to callers who can edit the
// project themselves. A limited token lists only the shares of projects it can still open.
shares.get("/", async (c) => {
  const u = requireUser(c);
  const projectId = c.req.query("project_id");
  const scope = callerScope(c);
  const only = scope && scope.others === "none" ? Object.keys(scope.projects) : null;
  const rows = projectId
    ? await all<ShareRow>(
        c.env.DB,
        `${SHARE_LIST_SELECT} WHERE s.project_id = ? ORDER BY s.created_at DESC LIMIT 1000`,
        u.id,
        (await loadProject(c, projectId, "viewer")).id,
      )
    : await all<ShareRow>(
        c.env.DB,
        `${SHARE_LIST_SELECT} WHERE (s.creator_id = ? OR p.owner_id = ?)${only ? " AND s.project_id IN (SELECT value FROM json_each(?))" : ""}
         ORDER BY s.created_at DESC LIMIT 1000`,
        u.id,
        u.id,
        u.id,
        ...(only ? [JSON.stringify(only)] : []),
      );
  const visible = rows.filter((s) => {
    const rank = shareRank(c, u, s);
    return (s.mode !== "upload" || rank >= RANK.editor) && (!scope || rank > 0);
  });
  return c.json({ shares: await toShares(c, visible) });
});

shares.post("/", async (c) => {
  const u = requireUser(c);
  const b = await body(c);
  const p = await loadProject(c, str(b.project_id, "project_id", 64), "editor");
  const mode = b.mode ?? "download";
  if (mode !== "download" && mode !== "upload") throw badRequest('mode must be "download" or "upload"');
  const upload = mode === "upload";
  let blobId: string | null = null;
  if (b.blob_id) {
    const blob = await one<Pick<BlobRow, "id" | "kind">>(
      c.env.DB,
      "SELECT id, kind FROM blobs WHERE id = ? AND project_id = ? AND status = 'active'",
      b.blob_id,
      p.id,
    );
    if (!blob) throw notFound("file");
    if (upload && blob.kind !== "dir") throw badRequest("upload links take files into a directory or a whole project");
    blobId = blob.id;
  }
  const pw = b.password ? String(b.password) : "";
  if (pw && (pw.length < 4 || pw.length > 128)) throw badRequest("password must be 4-128 characters");
  const expiresIn = b.expires_in == null ? null : int(b.expires_in, "expires_in", 60, 3650 * 86400);
  // Each mode keeps only its own limits.
  const limit = (v: unknown, field: string, max: number, applies: boolean) => (!applies || v == null ? null : int(v, field, 1, max));
  const maxDownloads = limit(b.max_downloads, "max_downloads", 1_000_000, !upload);
  const maxUploads = limit(b.max_uploads, "max_uploads", 1_000_000, upload);
  const maxUploadBytes = limit(b.max_upload_bytes, "max_upload_bytes", Number.MAX_SAFE_INTEGER, upload);

  const id = newId();
  await run(
    c.env.DB,
    `INSERT INTO shares (id, token, mode, project_id, blob_id, creator_id, password_hash, expires_at, max_downloads, max_uploads, max_upload_bytes, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id,
    newShareToken(),
    mode,
    p.id,
    blobId,
    u.id,
    pw ? await hashPassword(pw) : null,
    expiresIn ? now() + expiresIn * 1000 : null,
    maxDownloads,
    maxUploads,
    maxUploadBytes,
    now(),
  );
  const row = await one<ShareRow>(c.env.DB, `${SHARE_SELECT} WHERE s.id = ?`, id);
  return c.json((await toShares(c, [row!]))[0], 201);
});

// A limited token also needs to edit the project now: its role there, capped by its scope.
shares.delete("/:id", async (c) => {
  const u = requireUser(c);
  const s = await one<ShareRow>(c.env.DB, `${SHARE_LIST_SELECT} WHERE s.id = ?`, u.id, c.req.param("id"));
  if (!s) throw notFound("share");
  if (s.creator_id !== u.id && s.owner_id !== u.id && u.role !== "admin") throw forbidden();
  if (callerScope(c)) {
    const rank = shareRank(c, u, s);
    if (rank === 0) throw notFound("share");
    if (rank < RANK.editor)
      throw scopeRank(callerScope(c), s.project_id) < RANK.editor
        ? insufficientScope("deleting a share needs write access to its project")
        : forbidden("requires editor role");
  }
  await run(c.env.DB, "DELETE FROM shares WHERE id = ?", s.id);
  return c.body(null, 204);
});

// ---- Public access (/api/public/shares), no login

export const publicShares = new Hono<AppEnv>();

const ACCESS_TTL = 86400;
const accessCookie = (token: string) => `blift_share_${token}`;

const uploadsUsedUp = (s: ShareRow) =>
  (s.max_uploads != null && s.upload_count >= s.max_uploads) || (s.max_upload_bytes != null && s.upload_bytes >= s.max_upload_bytes);

async function loadShare(c: Ctx, token: string): Promise<ShareRow> {
  const s = await one<ShareRow>(c.env.DB, `${SHARE_SELECT} WHERE s.token = ?`, token);
  if (!s || (s.blob_id && !s.blob_name)) throw notFound("share");
  // An upload link of a disabled owner takes nothing.
  if (s.mode === "upload" && s.owner_status !== "active") throw notFound("share");
  if (s.storage_status !== "active") throw storageDisabled();
  if (s.expires_at && s.expires_at < now()) throw new ApiError(410, "share_expired", "this share has expired");
  if (s.mode === "download" && s.max_downloads != null && s.download_count >= s.max_downloads)
    throw new ApiError(410, "share_exhausted", "this share reached its download limit");
  if (s.mode === "upload" && uploadsUsedUp(s)) throw new ApiError(410, "share_exhausted", "this upload link reached its limit");
  return s;
}

async function isUnlocked(c: Ctx, s: ShareRow): Promise<boolean> {
  if (!s.password_hash) return true;
  const t = c.req.header("x-share-access") ?? c.req.query("access_token") ?? getCookie(c, accessCookie(s.token));
  const claims = await verifyJwt<JWTPayload & { typ?: string }>(c.env.APP_SECRET, t);
  return claims?.sub === s.id && claims.typ === "share";
}

/**
 * The directories from the share's root down to directory `id` (which must be inside the share),
 * the root itself left out: the directory's path as the share shows it.
 */
async function shareChain(c: Ctx, s: ShareRow, id: string) {
  const chain = await chainOf(c.env.DB, id);
  if (!s.blob_id) return chain;
  const at = chain.findIndex((d) => d.id === s.blob_id);
  if (at < 0) throw notFound("directory");
  return chain.slice(at + 1);
}

// Project and directory shares are browsed a directory at a time (`parent_id`, default: the
// share's root), by name with directories first; `cursor` continues a listing.
publicShares.get("/:token", async (c) => {
  const s = await loadShare(c, c.req.param("token"));
  const unlocked = await isUnlocked(c, s);
  const cursor = c.req.query("cursor") || undefined;
  if (!cursor) c.executionCtx.waitUntil(run(c.env.DB, "UPDATE shares SET view_count = view_count + 1 WHERE id = ?", s.id));
  const kind = !s.blob_id ? "project" : isFileShare(s) ? "blob" : "dir";
  if (s.mode === "upload") {
    // Uploaders learn where their files go and how much the link still takes, nothing else.
    return c.json({
      share: {
        token: s.token,
        mode: s.mode,
        kind,
        name: s.blob_name ?? s.project_name,
        description: s.blob_id ? "" : s.project_description,
        has_password: !!s.password_hash,
        locked: !unlocked,
        expires_at: s.expires_at,
        max_uploads: s.max_uploads,
        upload_count: s.upload_count,
        max_upload_bytes: s.max_upload_bytes,
        upload_bytes: s.upload_bytes,
        creator: s.creator_display_name || s.creator_username || "",
        created_at: s.created_at,
      },
    });
  }
  const pub = (b: BlobRow, path: string) => ({ id: b.id, kind: b.kind, name: b.name, path, size: b.size, content_type: b.content_type, created_at: b.created_at });
  let listing: object = {};
  if (unlocked && isFileShare(s)) {
    const rows = await all<BlobRow>(c.env.DB, "SELECT * FROM blobs WHERE id = ? AND status = 'active'", s.blob_id);
    listing = { blobs: rows.map((b) => pub(b, b.name)), next_cursor: null };
  } else if (unlocked) {
    const parentId = c.req.query("parent_id");
    const dir = parentId ? await requireDir(c.env.DB, s.project_id, parentId) : shareRoot(s);
    const chain = await shareChain(c, s, dir);
    const prefix = chain.map((d) => `${d.name}/`).join("");
    const page = await listBlobs(
      c.env.DB,
      { id: s.project_id, blob_count: s.project_blob_count },
      { dir, sort: "name", order: "asc", limit: int(c.req.query("limit") ?? 5000, "limit", 1, 5000), cursor },
    );
    listing = { dir: dirInfo(chain), blobs: page.rows.map((b) => pub(b, prefix + b.name)), next_cursor: page.next_cursor };
  }
  return c.json({
    share: {
      token: s.token,
      mode: s.mode,
      kind,
      name: s.blob_name ?? s.project_name,
      has_password: !!s.password_hash,
      locked: !unlocked,
      expires_at: s.expires_at,
      max_downloads: s.max_downloads,
      download_count: s.download_count,
      creator: s.creator_display_name || s.creator_username || "",
      created_at: s.created_at,
      file_count: kind === "blob" ? 1 : kind === "project" ? s.project_blob_count : null,
      total_bytes: kind === "blob" ? (s.blob_size ?? 0) : kind === "project" ? s.project_used_bytes : null,
    },
    ...listing,
  });
});

publicShares.post("/:token/unlock", async (c) => {
  const s = await loadShare(c, c.req.param("token"));
  const pw = String((await body(c)).password ?? "");
  if (s.password_hash && !(await verifyPassword(pw, s.password_hash)))
    throw new ApiError(403, "invalid_password", "wrong password");
  const access = await signJwt(c.env.APP_SECRET, { sub: s.id, typ: "share" }, ACCESS_TTL);
  setCookie(c, accessCookie(s.token), access, {
    httpOnly: true,
    secure: isSecure(c),
    sameSite: "Lax",
    path: `/api/public/shares/${s.token}`,
    maxAge: ACCESS_TTL,
  });
  return c.json({ access_token: access });
});

/** The shared file a download asks for, by id or by path; 404 when the share does not cover it. */
async function shareBlob(c: Ctx, s: ShareRow, by: { id: string } | { path: string[] }): Promise<BlobRow> {
  if (s.mode !== "download") throw notFound("file");
  const db = c.env.DB;
  let blob: BlobRow | null;
  if ("id" in by) {
    blob = await one<BlobRow>(db, "SELECT * FROM blobs WHERE id = ? AND project_id = ? AND status = 'active'", by.id, s.project_id);
    // Inside the shared directory?
    if (blob && s.blob_id && s.blob_id !== blob.id) await shareChain(c, s, blob.parent_id).catch(() => (blob = null));
  } else if (isFileShare(s)) {
    blob = by.path.length === 1 && by.path[0] === s.blob_name ? await one<BlobRow>(db, "SELECT * FROM blobs WHERE id = ? AND status = 'active'", s.blob_id) : null;
  } else {
    blob = await findPath(db, s.project_id, by.path, shareRoot(s));
  }
  if (!blob || blob.kind !== "file") throw notFound("file");
  return blob;
}

/** Counts one download of a shared file and returns a presigned URL for it. */
async function shareDownload(c: Ctx, s: ShareRow, blob: BlobRow): Promise<string> {
  // Count first; the WHERE clause enforces max_downloads atomically.
  const ok = await run(
    c.env.DB,
    "UPDATE shares SET download_count = download_count + 1 WHERE id = ? AND (max_downloads IS NULL OR download_count < max_downloads)",
    s.id,
  );
  if (!ok) throw new ApiError(410, "share_exhausted", "this share reached its download limit");

  const { s3 } = await storageFor(c.env, blob.storage_id);
  const url = await s3.presignGet(blob.object_key, DOWNLOAD_TTL, blob.name);
  c.set("statsUser", s.owner_id);
  addStats(c, { downloads: 1, download_bytes: blob.size });
  c.executionCtx.waitUntil(run(c.env.DB, "UPDATE blobs SET download_count = download_count + 1 WHERE id = ?", blob.id));
  return url;
}

publicShares.get("/:token/blobs/:blobId/download", async (c) => {
  const s = await loadShare(c, c.req.param("token"));
  if (!(await isUnlocked(c, s))) throw new ApiError(403, "invalid_password", "password required");
  const url = await shareDownload(c, s, await shareBlob(c, s, { id: c.req.param("blobId") }));
  if (c.req.query("redirect") === "1") return c.redirect(url, 302);
  return c.json({ url, expires_at: now() + DOWNLOAD_TTL * 1000 });
});

// ---- Direct links for wget, curl and scripts: /s/<token> and /s/<token>/<path> (aliases, see
// app.ts). A file redirects to a presigned URL, counted like any share download; a project or
// directory share without a path lists one direct link per file. Answers are text/plain, errors too.

/** Direct links a project or directory share lists at /s/<token> (its first files, top directories first). */
export const DIRECT_LIST_LIMIT = 1000;

publicShares.on(["GET"], ["/:token/direct", "/:token/direct/:path{.+}"], async (c) => {
  const token = c.req.param("token");
  const name = c.req.param("path");
  const origin = publicOrigin(c);
  const page = `${origin}/s/${encodeURIComponent(token)}`;
  // A chat app previewing /s/<token>/<name> gets the share page rather than using up a download.
  if (isLinkPreview(c.req.raw)) return c.redirect(page, 302);
  try {
    const s = await loadShare(c, token);
    if (s.mode === "upload") throw new ApiError(404, "not_found", `this is an upload link; open ${page} in a browser`);
    if (!(await isUnlocked(c, s)))
      throw new ApiError(403, "invalid_password", `this share is password protected; open ${page} in a browser`);
    if (name === undefined && !isFileShare(s)) {
      const files = await subtreeFiles(c.env.DB, s.project_id, shareRoot(s), DIRECT_LIST_LIMIT);
      const access = c.req.query("access_token");
      const suffix = access ? `?access_token=${encodeURIComponent(access)}` : "";
      c.executionCtx.waitUntil(run(c.env.DB, "UPDATE shares SET view_count = view_count + 1 WHERE id = ?", s.id));
      return c.text(files.map((f) => `${directLink(origin, s.token, f.path)}${suffix}\n`).join(""));
    }
    const blob = await shareBlob(c, s, name === undefined ? { id: s.blob_id! } : { path: splitPath(name) });
    // HEAD describes the file without counting a download (wget asks first with some options).
    if (c.req.method === "HEAD")
      return c.body(null, 200, {
        "content-type": blob.content_type,
        "content-length": String(blob.size),
        "content-disposition": contentDisposition(blob.name),
      });
    return c.redirect(await shareDownload(c, s, blob), 302);
  } catch (e) {
    if (!(e instanceof ApiError)) throw e;
    // A browser that followed a direct link sees the problem (or the password prompt) on the page.
    if (wantsPage(c.req.raw)) return c.redirect(page, 302);
    return c.text(`${e.message} (${e.code})\n`, e.status as 404);
  }
});

// ---- Upload links (mode 'upload'): anonymous uploads into the share's project or directory. Uploaders can
// only add files: nothing is listed, downloaded or replaced (a taken name becomes "name (1).ext").
// Bytes go straight to S3 like every other upload; usage and stats are charged to the project
// owner. Each init hands out an upload token (a JWT for that one pending blob of that link), which
// the later calls (parts, complete, abort) send as X-Upload-Token; they work while the link exists,
// so an upload that has started can finish after the link expires.

/** The pending upload named by the URL, if the upload token is for it and its link. */
async function loadUpload(c: Ctx) {
  const s = await one<ShareRow>(c.env.DB, `${SHARE_SELECT} WHERE s.token = ? AND s.mode = 'upload'`, c.req.param("token"));
  const blobId = c.req.param("blobId");
  const claims = await verifyJwt<JWTPayload & { typ?: string; sid?: string }>(c.env.APP_SECRET, c.req.header("x-upload-token"));
  if (!s || claims?.typ !== "upload" || claims.sid !== s.id || claims.sub !== blobId) throw notFound("upload");
  if (s.storage_status !== "active") throw storageDisabled();
  const blob = await one<BlobRow>(c.env.DB, `${BLOB_SELECT} WHERE b.id = ? AND b.project_id = ? AND b.status = 'pending'`, blobId, s.project_id);
  if (!blob) throw notFound("upload");
  c.set("statsUser", s.owner_id);
  return { s, blob };
}

publicShares.post("/:token/uploads", async (c) => {
  const s = await loadShare(c, c.req.param("token"));
  if (s.mode !== "upload") throw notFound("share");
  if (!(await isUnlocked(c, s))) throw new ApiError(403, "invalid_password", "password required");
  const req = uploadRequest(await body(c));
  if (s.max_upload_bytes != null && s.upload_bytes + req.size > s.max_upload_bytes)
    throw new ApiError(413, "upload_too_large", "the file is larger than what this upload link can still take");
  c.set("statsUser", s.owner_id);
  const project = { id: s.project_id, owner_id: s.owner_id, storage_id: s.project_storage_id };
  const init = await startUpload(c, project, { ...req, parentId: shareRoot(s), overwrite: false, uploaderId: null, viaInbox: true });
  const upload_token = await signJwt(c.env.APP_SECRET, { sub: init.blob_id, sid: s.id, typ: "upload" }, UPLOAD_TTL);
  return c.json({ ...init, upload_token }, 201);
});

publicShares.post("/:token/uploads/:blobId/parts", async (c) => {
  const { blob } = await loadUpload(c);
  return c.json(await partUrls(c, blob, (await body<{ part_numbers?: unknown }>(c)).part_numbers));
});

publicShares.post("/:token/uploads/:blobId/complete", async (c) => {
  const { s, blob } = await loadUpload(c);
  const given = ((await c.req.json().catch(() => ({}))) as { parts?: unknown }).parts;
  // Count the file first: the WHERE clause keeps the link within its limits when uploads race.
  const counted = await run(
    c.env.DB,
    `UPDATE shares SET upload_count = upload_count + 1, upload_bytes = upload_bytes + ?
     WHERE id = ? AND (max_uploads IS NULL OR upload_count < max_uploads) AND (max_upload_bytes IS NULL OR upload_bytes + ? <= max_upload_bytes)`,
    blob.size,
    s.id,
    blob.size,
  );
  if (!counted) {
    await abortUpload(c, blob);
    throw new ApiError(410, "share_exhausted", "this upload link reached its limit");
  }
  try {
    const name = await finishUpload(c, blob, { id: s.project_id, owner_id: s.owner_id }, given);
    return c.json({ name, size: blob.size });
  } catch (e) {
    // Not stored (yet): give the file's share of the limits back.
    await run(c.env.DB, "UPDATE shares SET upload_count = upload_count - 1, upload_bytes = upload_bytes - ? WHERE id = ?", blob.size, s.id);
    throw e;
  }
});

publicShares.delete("/:token/uploads/:blobId", async (c) => {
  const { blob } = await loadUpload(c);
  await abortUpload(c, blob);
  return c.body(null, 204);
});
