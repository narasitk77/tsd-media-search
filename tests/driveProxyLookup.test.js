'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { findProxyFor } = require('../models/driveModel');

// Fake Drive client: `layout` = { files: [...], folders: { id: parents[] } }
function fakeDrive(layout) {
  return {
    files: {
      list: async () => ({ data: { files: layout.files } }),
      get: async ({ fileId }) => {
        if (!(fileId in layout.folders)) throw new Error('unknown folder ' + fileId);
        return { data: { parents: layout.folders[fileId] } };
      },
    },
  };
}

test('cross-shoot proxy with same name is rejected — sibling Sub folder wins', async () => {
  // ShootA: cardA/{clipA,subA}, ShootB: cardB/subB. Sony restarts numbering →
  // both shoots have C0001S03.MP4. Old code picked the smaller (ShootB's!).
  const drive = fakeDrive({
    files: [
      { id: 'mA', name: 'C0001.MXF',     parents: ['clipA'], mimeType: 'application/mxf' },
      { id: 'pB', name: 'C0001S03.MP4',  parents: ['subB'],  mimeType: 'video/mp4', size: '100' },
      { id: 'pA', name: 'C0001S03.MP4',  parents: ['subA'],  mimeType: 'video/mp4', size: '900000' },
    ],
    folders: { clipA: ['cardA'], subA: ['cardA'], subB: ['cardB'] },
  });
  const proxy = await findProxyFor(drive, { id: 'mA', name: 'C0001.MXF', parents: ['clipA'] });
  assert.equal(proxy && proxy.id, 'pA');
});

test('same-folder proxy matches (tier A) without folder walks', async () => {
  const drive = fakeDrive({
    files: [
      { id: 'mS', name: 'D0001.MXF', parents: ['x'], mimeType: 'application/mxf' },
      { id: 'pS', name: 'D0001.MP4', parents: ['x'], mimeType: 'video/mp4', size: '5' },
    ],
    folders: {}, // any files.get would throw — tier A must not need one
  });
  const proxy = await findProxyFor(drive, { id: 'mS', name: 'D0001.MXF', parents: ['x'] });
  assert.equal(proxy && proxy.id, 'pS');
});

test('only a foreign same-name candidate exists → no proxy (never pair drive-wide)', async () => {
  const drive = fakeDrive({
    files: [
      { id: 'pF', name: 'E0001S03.MP4', parents: ['subF'], mimeType: 'video/mp4', size: '10' },
    ],
    folders: { clipC: ['cardC'], subF: ['cardF'] },
  });
  const proxy = await findProxyFor(drive, { id: 'mC', name: 'E0001.MXF', parents: ['clipC'] });
  assert.equal(proxy, null);
});

test('master without parents info → no proxy', async () => {
  const drive = fakeDrive({ files: [], folders: {} });
  const proxy = await findProxyFor(drive, { id: 'mN', name: 'F0001.MXF' });
  assert.equal(proxy, null);
});
