'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { splitName, proxyRank, pickBestProxy } = require('../lib/proxyMatcher');

test('splitName', () => {
  assert.deepEqual(splitName('C0001S03.MP4'), { stem: 'C0001S03', ext: 'mp4' });
  assert.deepEqual(splitName('C0001.MXF'),    { stem: 'C0001', ext: 'mxf' });
  assert.deepEqual(splitName('noext'),        { stem: 'noext', ext: '' });
  assert.deepEqual(splitName('.hidden'),      { stem: '.hidden', ext: '' });
  assert.deepEqual(splitName('a.b.c.mp4'),    { stem: 'a.b.c', ext: 'mp4' });
});

test('rank 1 — Sony Sub suffix', () => {
  assert.equal(proxyRank('C0001.MXF', 'C0001S03.MP4'), 1);
  assert.equal(proxyRank('C0001.MXF', 'c0001s03.mp4'), 1);   // case-insensitive
  assert.equal(proxyRank('C0001.MXF', 'C0001S3.MP4'),  1);   // 1 digit
  assert.equal(proxyRank('C0001.MXF', 'C0001S123.MP4'), 1);  // 3 digits
  assert.equal(proxyRank('A003C012_240101_R1AB.MXF', 'A003C012_240101_R1ABS02.MP4'), 1);
});

test('rank 2 — same stem, proxy extension', () => {
  assert.equal(proxyRank('C0001.MXF', 'C0001.MP4'), 2);
  assert.equal(proxyRank('สัมภาษณ์นายก.MXF', 'สัมภาษณ์นายก.mp4'), 2); // Thai names
  assert.equal(proxyRank('C0001.MXF', 'C0001.MOV'), 2);
});

test('rank 3 — keyword suffix', () => {
  assert.equal(proxyRank('C0001.MXF', 'C0001_proxy.mp4'), 3);
  assert.equal(proxyRank('C0001.MXF', 'C0001-prx.MP4'), 3);
  assert.equal(proxyRank('C0001.MXF', 'C0001 lowres.mp4'), 3);
});

test('non-matches', () => {
  assert.equal(proxyRank('C0001.MXF', 'C0010.MP4'), null);       // different clip
  assert.equal(proxyRank('C0001.MXF', 'C0001S03.MXF'), null);    // proxy ext not playable
  assert.equal(proxyRank('C0001.MXF', 'C00012.MP4'), null);      // C0001 prefix of C00012 but no S-suffix
  assert.equal(proxyRank('C0001.MP4', 'C0001.MP4'), null);       // same file
  assert.equal(proxyRank('C0001.MXF', 'C0001extra.mp4'), null);  // junk suffix, no separator/keyword
  assert.equal(proxyRank('C0001.MXF', 'C0001_final.mp4'), null); // unknown keyword
  assert.equal(proxyRank('', 'C0001.MP4'), null);
  assert.equal(proxyRank('C0001.MXF', ''), null);
});

test('MP4 master can still pair with its Sub proxy', () => {
  // Sony XAVC-S: master C0001.MP4 in CLIP/, proxy C0001S03.MP4 in SUB/
  assert.equal(proxyRank('C0001.MP4', 'C0001S03.MP4'), 1);
});

test('pickBestProxy — rank order then size', () => {
  const best = pickBestProxy('C0001.MXF', [
    { id: 'a', name: 'C0001.MP4',      size: '900000' },
    { id: 'b', name: 'C0001S03.MP4',   size: '500000' },
    { id: 'c', name: 'C0001_proxy.mp4', size: '100' },
    { id: 'd', name: 'C0010.MP4',      size: '1' },
  ]);
  assert.equal(best.id, 'b'); // rank 1 wins over smaller rank-3 file

  const sizeTie = pickBestProxy('C0001.MXF', [
    { id: 'big',   name: 'C0001S02.MP4', size: '900000' },
    { id: 'small', name: 'C0001S03.MP4', size: '500000' },
    { id: 'nul',   name: 'C0001S04.MP4' },
  ]);
  assert.equal(sizeTie.id, 'small'); // same rank → smaller size; null size last

  assert.equal(pickBestProxy('C0001.MXF', [{ id: 'x', name: 'D0001.MP4' }]), null);
  assert.equal(pickBestProxy('C0001.MXF', []), null);
  assert.equal(pickBestProxy('C0001.MXF', null), null);
});
