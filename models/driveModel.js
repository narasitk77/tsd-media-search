'use strict';
/**
 * Google Drive search — surfaces media from our Shared Drive alongside Mimir.
 *
 * Two auth paths (per-user preferred, service account as fallback):
 *   1. Per-user OAuth — uses the logged-in user's Google token (already granted
 *      `drive.metadata.readonly` at login). No service account needed. The
 *      controller passes { accessToken, refreshToken } from the session.
 *   2. Service account — set GOOGLE_SA_KEY_FILE (+ optional GOOGLE_DWD_SUBJECT).
 *
 * Config (.env):
 *   DRIVE_SEARCH_ENABLED=1            # master switch (works for either path)
 *   DRIVE_SHARED_DRIVE_ID=0A...       # scope to one Shared Drive (recommended)
 *   GOOGLE_SA_KEY_FILE=/path/sa.json  # only for the service-account path
 *   GOOGLE_DWD_SUBJECT=you@thestandard.co
 *
 * Disabled or no usable auth → every function no-ops (search returns []), so the
 * app runs exactly as before and Drive never breaks the primary Mimir search.
 *
 * Quota discipline: search results carry thumbnailLink already — we cache it so
 * the thumbnail proxy answers without extra files.get calls (N per page → 0).
 * Video previews play the camera's proxy MP4 (Sub-folder naming, see
 * lib/proxyMatcher) via the Drive preview iframe; masters (.MXF) stay
 * download-only through the Drive UI.
 */
const fs = require('fs');
const { google } = require('googleapis');
const { pickBestProxy, proxyRank, splitName } = require('../lib/proxyMatcher');

const SHARED_DRIVE_ID = process.env.DRIVE_SHARED_DRIVE_ID || '';
const KEY_FILE        = process.env.GOOGLE_SA_KEY_FILE || '';
const DWD_SUBJECT     = process.env.GOOGLE_DWD_SUBJECT || '';
const SCOPES          = ['https://www.googleapis.com/auth/drive.readonly'];

function isEnabled() {
  return process.env.DRIVE_SEARCH_ENABLED === '1';
}

// ── Auth clients ──────────────────────────────────────────────
let _saDrive = null;
function saClient() {
  if (!KEY_FILE || !fs.existsSync(KEY_FILE)) return null;
  if (_saDrive) return _saDrive;
  const auth = new google.auth.GoogleAuth({
    keyFile: KEY_FILE,
    scopes: SCOPES,
    clientOptions: DWD_SUBJECT ? { subject: DWD_SUBJECT } : {},
  });
  _saDrive = google.drive({ version: 'v3', auth });
  return _saDrive;
}

// Per-request client built from the logged-in user's Google token.
function userClient(auth) {
  if (!auth || !auth.accessToken) return null;
  const o = new google.auth.OAuth2(
    process.env.GOOGLE_CLIENT_ID,
    process.env.GOOGLE_CLIENT_SECRET,
    process.env.GOOGLE_CALLBACK_URL
  );
  o.setCredentials({
    access_token:  auth.accessToken,
    refresh_token: auth.refreshToken || undefined, // enables auto-refresh when present
  });
  return google.drive({ version: 'v3', auth: o });
}

// Prefer the user's own access; fall back to the service account if configured.
function resolveClient(auth) {
  return userClient(auth) || saClient();
}

// ── TTL caches (module-level; safe: values are per-file, not per-user) ─────
function makeTtlCache(ttlMs, maxSize) {
  const map = new Map();
  return {
    get(key) {
      const e = map.get(key);
      if (!e) return undefined;
      if (Date.now() - e.ts > ttlMs) { map.delete(key); return undefined; }
      return e.val;
    },
    set(key, val) {
      if (map.has(key)) map.delete(key);
      map.set(key, { val, ts: Date.now() });
      if (map.size > maxSize) map.delete(map.keys().next().value); // evict oldest
    },
  };
}
// Thumb cache is keyed per user (email:fileId) so one user's signed link is
// never served to another whose own Drive ACL might not allow the file.
// A `null` value is a negative entry — "Drive has no thumbnail for this file"
// (e.g. MXF masters) — so repeat renders don't burn a files.get every time.
const thumbCache  = makeTtlCache(30 * 60 * 1000, 5000); // email:fileId → thumbnailLink | null
const proxyCache  = makeTtlCache(10 * 60 * 1000, 2000); // fileId → proxy file | null
const folderCache = makeTtlCache(30 * 60 * 1000, 2000); // folderId → parents[]

function thumbKey(auth, fileId) {
  return ((auth && auth.email) || 'sa') + ':' + fileId;
}

// ── Helpers ───────────────────────────────────────────────────
function esc(s) { return String(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'"); }

// Broadcast masters (.MXF) come back from Drive as application/mxf — not
// video/* — so classify by name too, or they vanish from results entirely.
function mediaTypeOf(mime, name) {
  if (mime) {
    if (mime.startsWith('video/')) return 'video';
    if (mime.startsWith('image/')) return 'image';
    if (mime === 'application/mxf') return 'video';
  }
  if (name && /\.mxf$/i.test(name)) return 'video';
  return null;
}

function toItem(f) {
  const mt = mediaTypeOf(f.mimeType, f.name);
  const vmeta = f.videoMediaMetadata || {};
  const imeta = f.imageMediaMetadata || {};
  return {
    id:           `drive:${f.id}`,
    source:       'drive',
    mediaType:    mt || 'image',
    title:        f.name || 'ไม่มีชื่อ',
    thumbnail:    `/proxy/thumbnail/drive:${f.id}`,
    created:      f.createdTime || null,
    modified:     f.modifiedTime || null,
    duration:     vmeta.durationMillis ? Math.round(Number(vmeta.durationMillis) / 1000) : null,
    fileSize:     f.size ? Number(f.size) : null,
    width:        vmeta.width || imeta.width || null,
    height:       vmeta.height || imeta.height || null,
    mimeType:     f.mimeType || null,
    sourcePath:   null,
    rootFolder:   null,
    photographer: null,
    downloadUrl:  f.webViewLink || null,
    externalUrl:  f.webViewLink || null,
  };
}

const LIST_FIELDS = 'files(id,name,mimeType,size,parents,createdTime,modifiedTime,thumbnailLink,webViewLink,webContentLink,videoMediaMetadata,imageMediaMetadata)';

function listParams(q, pageSize) {
  const p = {
    q,
    pageSize,
    fields: `nextPageToken,${LIST_FIELDS}`,
    spaces: 'drive',
    orderBy: 'modifiedTime desc',
    supportsAllDrives: true,
    includeItemsFromAllDrives: true,
  };
  if (SHARED_DRIVE_ID) { p.corpora = 'drive'; p.driveId = SHARED_DRIVE_ID; }
  else { p.corpora = 'allDrives'; }
  return p;
}

// mimeType clauses per media filter — includes application/mxf so masters show
// up, plus application/octet-stream (NAS/rclone uploads often tag MXF that way;
// non-MXF octet-streams are dropped client-side by mediaTypeOf).
const VIDEO_MIME_CLAUSE = "(mimeType contains 'video/' or mimeType = 'application/mxf' or mimeType = 'application/octet-stream')";
function typeClauseFor(mediaType) {
  if (mediaType === 'image') return "mimeType contains 'image/'";
  if (mediaType === 'video') return VIDEO_MIME_CLAUSE;
  return `(mimeType contains 'image/' or ${VIDEO_MIME_CLAUSE.slice(1, -1)})`;
}

// ── Search ────────────────────────────────────────────────────
/**
 * Keyword search across the Shared Drive. Returns [] when disabled, no auth, or
 * on error. Tries `fullText` (broad) and falls back to `name` (works even with
 * the metadata-only scope).
 */
async function searchDrive(query, { mediaType = 'all', limit = 24, auth } = {}) {
  if (!isEnabled() || !query || !query.trim()) return [];
  const drive = resolveClient(auth);
  if (!drive) return [];

  const term = esc(query.trim());
  const typeClause = typeClauseFor(mediaType);

  const run = async (textClause) => {
    const q = `${typeClause} and trashed = false and ${textClause}`;
    const r = await drive.files.list(listParams(q, limit));
    const files = (r.data.files || []).filter(f => mediaTypeOf(f.mimeType, f.name));
    // Remember thumbnail links (or their absence) so the thumbnail proxy needs
    // no extra API call — negative entries cover MXF masters with no rendition.
    files.forEach(f => thumbCache.set(thumbKey(auth, f.id), f.thumbnailLink || null));
    return files.map(toItem);
  };

  try {
    return await run(`fullText contains '${term}'`);
  } catch (e1) {
    try {
      return await run(`name contains '${term}'`); // metadata-scope-safe fallback
    } catch (e2) {
      console.warn('[driveModel] search failed:', e2.message);
      return [];
    }
  }
}

// Fresh thumbnail URL for a Drive file — cache first (populated by search),
// files.get only on a miss. Cache is per-user; null = known-absent thumbnail.
async function getThumbnailUrl(fileId, auth) {
  const key = thumbKey(auth, fileId);
  const cached = thumbCache.get(key);
  if (cached !== undefined) {
    if (cached) return cached;
    throw new Error('no thumbnail (cached)');
  }
  const drive = resolveClient(auth);
  if (!drive) throw new Error('drive not available');
  const r = await drive.files.get({ fileId, fields: 'thumbnailLink', supportsAllDrives: true });
  thumbCache.set(key, r.data.thumbnailLink || null);
  if (r.data.thumbnailLink) return r.data.thumbnailLink;
  throw new Error('no thumbnail');
}

// ── Camera-proxy lookup ───────────────────────────────────────
// Parents of a folder, cached — used to walk one level up (card folder).
async function folderParents(drive, folderId) {
  const cached = folderCache.get(folderId);
  if (cached !== undefined) return cached;
  let parents = [];
  try {
    const r = await drive.files.get({ fileId: folderId, fields: 'parents', supportsAllDrives: true });
    parents = r.data.parents || [];
  } catch (_) { /* leave empty — treated as "no cousin match possible" */ }
  folderCache.set(folderId, parents);
  return parents;
}

function intersects(a, b) { return (a || []).some(x => (b || []).includes(x)); }

/**
 * Find the camera proxy MP4 for a master video file (e.g. Sony Sub folder:
 * C0001.MXF ↔ C0001S03.MP4). Sony clip numbering restarts on every card, so
 * name match alone WILL pair across shoots — candidates must live in the
 * master's own folder (tier A) or a sibling folder like Clip/ ↔ Sub/ under the
 * same card folder (tier B). No folder match → no proxy; never pair drive-wide.
 * Cached per master; never throws — a proxy is an enhancement, not a requirement.
 */
async function findProxyFor(drive, file) {
  const cached = proxyCache.get(file.id);
  if (cached !== undefined) return cached;

  const { stem } = splitName(file.name);
  const masterParents = file.parents || [];
  let result = null;
  if (stem && stem.length >= 2 && masterParents.length) {
    try {
      // `name contains` does prefix matching → catches C0001S03.MP4, C0001.MP4, C0001_proxy.mp4
      const q = `mimeType contains 'video/' and trashed = false and name contains '${esc(stem)}'`;
      const r = await drive.files.list(listParams(q, 100));
      const ranked = (r.data.files || [])
        .filter(f => f.id !== file.id && proxyRank(file.name, f.name) !== null);

      // Tier A — proxy sits in the same folder as the master
      const tierA = ranked.filter(f => intersects(f.parents, masterParents));
      result = pickBestProxy(file.name, tierA);

      // Tier B — sibling folder under the same card folder (Clip/ ↔ Sub/)
      if (!result) {
        const masterGrand = (await Promise.all(masterParents.map(p => folderParents(drive, p)))).flat();
        if (masterGrand.length) {
          const rest = ranked.filter(f => !tierA.includes(f) && (f.parents || []).length);
          const parentIds = [...new Set(rest.flatMap(f => f.parents))].slice(0, 5);
          const cousinParents = [];
          for (const pid of parentIds) {
            if (intersects(await folderParents(drive, pid), masterGrand)) cousinParents.push(pid);
          }
          const tierB = rest.filter(f => intersects(f.parents, cousinParents));
          result = pickBestProxy(file.name, tierB);
        }
      }
      result = result || null;
    } catch (e) {
      console.warn('[driveModel] proxy lookup failed:', e.message);
      result = null;
    }
  }
  proxyCache.set(file.id, result);
  return result;
}

// Full detail for the modal.
async function getAssetById(fileId, auth) {
  const drive = resolveClient(auth);
  if (!drive) throw new Error('drive not available');
  const r = await drive.files.get({
    fileId,
    fields: `id,name,mimeType,size,parents,createdTime,modifiedTime,thumbnailLink,webViewLink,webContentLink,videoMediaMetadata,imageMediaMetadata`,
    supportsAllDrives: true,
  });
  thumbCache.set(thumbKey(auth, fileId), r.data.thumbnailLink || null);

  const base = toItem(r.data);
  const isVideo = base.mediaType === 'video';

  // Videos: prefer the camera's proxy MP4 for the preview iframe — masters
  // (.MXF) have no Drive rendition and would show "no preview".
  let previewUrl = null;
  let previewProxyName = null;
  if (isVideo) {
    const proxy = await findProxyFor(drive, r.data);
    if (proxy) {
      previewUrl = `https://drive.google.com/file/d/${proxy.id}/preview`;
      previewProxyName = proxy.name || null;
      // Master MXF carries no videoMediaMetadata — borrow duration from the proxy.
      const pMeta = proxy.videoMediaMetadata || {};
      if (!base.duration && pMeta.durationMillis) {
        base.duration = Math.round(Number(pMeta.durationMillis) / 1000);
      }
    } else {
      previewUrl = `https://drive.google.com/file/d/${fileId}/preview`;
    }
  } else {
    previewUrl = r.data.webContentLink || null;
  }

  return {
    ...base,
    previewUrl,
    previewIsIframe: isVideo,
    previewProxyName,
    thumbUrl:    base.thumbnail,
    // Shareable Drive page URL — download flows go through /download/:id (302 → this page)
    highResUrl:  r.data.webViewLink || `https://drive.google.com/file/d/${fileId}/view`,
    vttUrl:      null,
    fileType:    (r.data.mimeType || '').split('/')[1] || null,
  };
}

module.exports = { isEnabled, searchDrive, getThumbnailUrl, getAssetById, findProxyFor };
