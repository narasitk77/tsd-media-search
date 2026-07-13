'use strict';

const mimirModel = require('../models/mimirModel');
const driveModel = require('../models/driveModel');
const logModel   = require('../models/logModel');

const VALID_SORT_BY    = new Set(['date', 'title']);
const VALID_SORT_ORDER = new Set(['asc', 'desc']);
const VALID_PAGE_SIZES = new Set([24, 48, 96]);

function str(v) { return (v || '').trim(); }

// Per-user Google Drive auth from the session (granted at login).
// email scopes the per-user thumbnail cache in driveModel.
function driveAuth(req) {
  return {
    accessToken:  req.session && req.session.gToken,
    refreshToken: req.session && req.session.gRefresh,
    email:        req.user && req.user.email,
  };
}

// ── Home ──────────────────────────────────────────────────────
async function index(req, res) {
  let stats = { images: 0, videos: 0, total: 0 };
  let recentFolders = [];
  try { [stats, recentFolders] = await Promise.all([mimirModel.getStats(), mimirModel.getRecentFolders(7)]); } catch (_) {}

  res.render('index', {
    title:             'Mimir Media Search',
    results:           null,
    query:             '',
    mediaType:         'all',
    page:              1,
    totalPages:        0,
    total:             0,
    fetched:           0,
    exhausted:         true,
    mode:              null,
    // Advanced search fields
    searchTitle:       '',
    searchPeople:      '',
    searchDescription: '',
    searchTranscript:  '',
    searchLabels:      '',
    searchMetadata:    '',
    searchFile:        '',
    searchDetectedText:'',
    dateFrom:          '',
    dateTo:            '',
    durationMin:       '',
    durationMax:       '',
    locationFilter:    '',
    sortBy:            'date',
    sortOrder:         'desc',
    pageSize:          24,
    stats,
    recentFolders,
    matchingFolders:   [],
    error:             null,
  });
}

// ── Search ─────────────────────────────────────────────────────
async function search(req, res) {
  const q                = str(req.query.q);
  const mediaType        = ['all', 'image', 'video'].includes(req.query.type) ? req.query.type : 'all';
  const page             = Math.max(1, parseInt(req.query.page, 10) || 1);
  const searchTitle      = str(req.query.searchTitle);
  const searchPeople     = str(req.query.searchPeople);
  const searchDescription= str(req.query.searchDescription);
  const searchTranscript = str(req.query.searchTranscript);
  const searchLabels     = str(req.query.searchLabels);
  const searchMetadata   = str(req.query.searchMetadata);
  const searchFile       = str(req.query.searchFile);
  const searchDetectedText = str(req.query.searchDetectedText);
  const dateFrom         = str(req.query.dateFrom);
  const dateTo           = str(req.query.dateTo);
  const durationMin      = str(req.query.durationMin);
  const durationMax      = str(req.query.durationMax);
  const locationFilter   = str(req.query.locationFilter);
  const sortBy           = VALID_SORT_BY.has(req.query.sortBy)       ? req.query.sortBy    : 'date';
  const sortOrder        = VALID_SORT_ORDER.has(req.query.sortOrder) ? req.query.sortOrder : 'desc';
  const pageSize         = VALID_PAGE_SIZES.has(parseInt(req.query.pageSize, 10))
    ? parseInt(req.query.pageSize, 10) : 24;
  const semantic         = req.query.semantic === '1';

  try {
    // Drive keyword query (only meaningful with a free-text q); shown on page 1.
    const driveQuery = q || searchTitle || searchTranscript || searchPeople || searchDescription;
    const [data, matchingFolders, driveItems] = await Promise.all([
      mimirModel.searchAssets({
        searchString:    q,
        searchTitle, searchPeople, searchDescription,
        searchTranscript, searchLabels, searchMetadata,
        searchFile, searchDetectedText,
        mediaType, page, pageSize,
        dateFrom, dateTo, durationMin, durationMax,
        locationFilter, sortBy, sortOrder,
        semantic,
      }),
      q ? mimirModel.searchFolders(q) : Promise.resolve([]),
      (page === 1 && driveQuery && driveModel.isEnabled())
        ? driveModel.searchDrive(driveQuery, { mediaType, limit: pageSize, auth: driveAuth(req) })
        : Promise.resolve([]),
    ]);

    // Surface our Shared Drive matches first (tagged source:'drive'); Mimir items keep source 'mimir'.
    if (driveItems.length) {
      (data.items || []).forEach(it => { if (!it.source) it.source = 'mimir'; });
      data.items  = [...driveItems, ...(data.items || [])];
      data.total  = (data.total || 0) + driveItems.length;
      data.driveCount = driveItems.length;
    }

    // Build a display query label for the results header
    const displayQuery = [q, searchTitle, searchPeople, searchDescription,
      searchTranscript, searchLabels, searchMetadata, searchFile, searchDetectedText]
      .filter(Boolean).join(' ');

    logModel.log(req.user && req.user.email, 'search', {
      q, searchTitle, searchPeople, searchDescription,
      searchTranscript, searchLabels, searchMetadata,
      searchFile, searchDetectedText,
      dateFrom, dateTo, durationMin, durationMax, locationFilter,
      mediaType, sortBy, sortOrder, pageSize, page,
      total: data.total,
    });

    res.render('index', {
      title:      displayQuery ? `"${displayQuery}" — Mimir Media Search` : 'Mimir Media Search',
      results:    data.items,
      query:      q,
      mediaType,
      page:       data.page,
      totalPages: data.totalPages,
      total:      data.total,
      apiTotal:   data.apiTotal,
      fetched:    data.fetched,
      exhausted:  data.exhausted,
      mode:       data.mode,
      searchTitle, searchPeople, searchDescription,
      searchTranscript, searchLabels, searchMetadata,
      searchFile, searchDetectedText,
      dateFrom, dateTo, durationMin, durationMax,
      locationFilter, sortBy, sortOrder, pageSize,
      displayQuery, semantic,
      matchingFolders,
      stats: null,
      error: null,
    });
  } catch (err) {
    console.error('[searchController] error:', err.message);
    const status = err.response && err.response.status;
    const isVectorDown = semantic && !status;
    const msg    = isVectorDown
      ? 'Semantic Search ยังไม่พร้อม กรุณา index ข้อมูลใน AI Metadata Tool ก่อน'
      : (status === 401 || status === 403)
        ? 'API ไม่มีสิทธิ์เข้าถึง กรุณาติดต่อผู้ดูแลระบบ'
        : 'ไม่สามารถเชื่อมต่อ Mimir ได้ กรุณาลองใหม่อีกครั้ง';
    res.render('index', {
      title: 'Mimir Media Search', results: [], query: q, mediaType,
      page: 1, totalPages: 0, total: 0, apiTotal: 0,
      fetched: 0, exhausted: true, mode: null,
      searchTitle, searchPeople, searchDescription,
      searchTranscript, searchLabels, searchMetadata,
      searchFile, searchDetectedText,
      dateFrom, dateTo, durationMin, durationMax,
      locationFilter, sortBy, sortOrder, pageSize,
      displayQuery: q, semantic, matchingFolders: [], stats: null, error: msg,
    });
  }
}

// ── Thumbnail proxy ────────────────────────────────────────────
async function thumbnailProxy(req, res) {
  try {
    const id = req.params.id;
    const url = id.startsWith('drive:')
      ? await driveModel.getThumbnailUrl(id.slice(6), driveAuth(req))
      : await mimirModel.getThumbnailUrl(id);
    res.redirect(302, url);
  } catch (_) {
    res.redirect(302, '/images/placeholder.svg');
  }
}

// ── VTT proxy (serves subtitle content server-side to avoid CORS) ─
async function vttProxy(req, res) {
  try {
    const text = await mimirModel.getVttContent(req.params.id);
    res.set('Content-Type', 'text/vtt; charset=utf-8');
    res.set('Cache-Control', 'public, max-age=3600');
    res.send(text);
  } catch (_) {
    res.status(404).end();
  }
}

// ── Download redirect (Drive files) ────────────────────────────
// Logs server-side, then hands the user to the Google Drive page — Google
// serves the bytes (master MXF etc.), our server never carries the file.
function download(req, res) {
  const id = req.params.id;
  if (!id.startsWith('drive:')) return res.status(400).json({ success: false, message: 'drive files only' });
  const fileId = id.slice(6);
  // title/type come from the client for log readability — same trust level as /log/download
  const title     = typeof req.query.title === 'string' ? req.query.title.slice(0, 200) : null;
  const mediaType = typeof req.query.type  === 'string' ? req.query.type.slice(0, 20)   : null;
  logModel.log(req.user && req.user.email, 'download', { assetId: id, title, mediaType, via: 'drive-redirect' });
  res.redirect(302, `https://drive.google.com/file/d/${encodeURIComponent(fileId)}/view`);
}

// ── Asset detail (JSON) ────────────────────────────────────────
async function assetDetail(req, res) {
  try {
    // ?raw=1 (admin only) — returns the raw Mimir API response for debugging
    if (req.query.raw === '1') {
      const adminEmails = (process.env.ADMIN_EMAILS || '').split(',').map(e => e.trim());
      if (!req.user || !adminEmails.includes(req.user.email)) {
        return res.status(403).json({ success: false, message: 'admin only' });
      }
      const raw = await mimirModel.getRawAsset(req.params.id);
      return res.json({ success: true, allKeys: Object.keys(raw), raw });
    }

    const id = req.params.id;
    const asset = id.startsWith('drive:')
      ? await driveModel.getAssetById(id.slice(6), driveAuth(req))
      : await mimirModel.getAssetById(id);
    logModel.log(req.user && req.user.email, 'view', { assetId: id, title: asset.title, mediaType: asset.mediaType, source: asset.source || 'mimir' });
    res.json({ success: true, asset });
  } catch (err) {
    console.error('[assetDetail] error:', err.message);
    res.status((err.response && err.response.status) || 500)
       .json({ success: false, message: err.message });
  }
}

module.exports = { index, search, thumbnailProxy, vttProxy, assetDetail, download };
