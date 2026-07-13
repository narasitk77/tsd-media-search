'use strict';
/**
 * Proxy matcher — pairs a camera master file (e.g. Sony .MXF) with its
 * browser-playable proxy (e.g. the .MP4 the camera writes into the Sub folder).
 *
 * Naming conventions covered (case-insensitive):
 *   rank 1 — Sony Sub-folder suffix:  C0001.MXF  ↔  C0001S03.MP4   (S + 1-3 digits)
 *   rank 2 — same stem, proxy ext:    C0001.MXF  ↔  C0001.MP4
 *   rank 3 — keyword suffix:          C0001.MXF  ↔  C0001_proxy.MP4 / C0001-prx.mp4
 *
 * Pure functions only — no Drive calls here. Used by driveModel (live lookup
 * today) and later by the AI Metadata Tool indexer (Phase 3) to persist
 * master→proxy pairs.
 */

// Extensions a proxy may have (browser/Drive-preview friendly).
const PROXY_EXTS = new Set(['mp4', 'm4v', 'mov', 'webm']);

// Keyword suffixes some DIT workflows append to proxy filenames.
const PROXY_KEYWORDS = new Set(['proxy', 'prx', 'pxy', 'lores', 'lowres', 'low']);

/** Split "C0001S03.MP4" → { stem: 'C0001S03', ext: 'mp4' } (ext lowercased, no dot). */
function splitName(name) {
  const s = String(name || '');
  const i = s.lastIndexOf('.');
  if (i <= 0) return { stem: s, ext: '' };
  return { stem: s.slice(0, i), ext: s.slice(i + 1).toLowerCase() };
}

/**
 * Relation rank of `candidateName` as a proxy for `masterName`.
 * Returns 1 (best) / 2 / 3, or null when not a proxy candidate.
 */
function proxyRank(masterName, candidateName) {
  const m = splitName(masterName);
  const c = splitName(candidateName);
  if (!m.stem || !c.stem) return null;
  if (!PROXY_EXTS.has(c.ext)) return null;

  const mStem = m.stem.toLowerCase();
  const cStem = c.stem.toLowerCase();

  // Same file (stem+ext identical) is not a proxy of itself
  if (mStem === cStem && m.ext === c.ext) return null;

  // rank 1 — Sony Sub suffix: <stem>S<digits>
  if (cStem.startsWith(mStem)) {
    const rest = cStem.slice(mStem.length);
    if (/^s\d{1,3}$/.test(rest)) return 1;
    // rank 3 — keyword suffix with separator: <stem>[_- .]proxy etc.
    if (/^[\s_\-.]/.test(rest)) {
      const kw = rest.replace(/^[\s_\-.]+/, '');
      if (PROXY_KEYWORDS.has(kw)) return 3;
    }
  }

  // rank 2 — identical stem, different (proxy) extension
  if (mStem === cStem) return 2;

  return null;
}

/**
 * Choose the best proxy among Drive file candidates [{ id, name, size?, ... }].
 * Order: rank asc, then smaller size first (nulls last). Returns the candidate
 * object or null.
 */
function pickBestProxy(masterName, candidates) {
  const ranked = [];
  for (const f of candidates || []) {
    const rank = proxyRank(masterName, f && f.name);
    if (rank !== null) ranked.push({ f, rank, size: f.size != null ? Number(f.size) : null });
  }
  if (!ranked.length) return null;
  ranked.sort((a, b) => {
    if (a.rank !== b.rank) return a.rank - b.rank;
    if (a.size == null && b.size == null) return 0;
    if (a.size == null) return 1;
    if (b.size == null) return -1;
    return a.size - b.size;
  });
  return ranked[0].f;
}

module.exports = { splitName, proxyRank, pickBestProxy, PROXY_EXTS };
