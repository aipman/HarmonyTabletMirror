const assert = require('node:assert/strict');
const { test } = require('node:test');
const { inspectAnnexB, annexBCodec } = require('../../desktop/renderer/avc.js');

test('detects AVC codec, configuration and keyframe in mixed start codes', () => {
  const stream = Uint8Array.of(0, 0, 0, 1, 0x67, 0x64, 0, 0x28, 0, 0, 1, 0x68, 0xe0, 0, 0, 1, 0x65, 0x80);
  const info = inspectAnnexB(stream);
  assert.equal(info.key, true);
  assert.equal(info.picture, true);
  assert.equal(annexBCodec(info.sps), 'avc1.640028');
  assert.deepEqual([...info.pps], [0, 0, 1, 0x68, 0xe0]);
});

test('recognizes configurations and delta pictures separately', () => {
  assert.equal(inspectAnnexB(Uint8Array.of(0, 0, 1, 0x68, 1)).picture, false);
  const delta = inspectAnnexB(Uint8Array.of(0, 0, 1, 0x41, 1));
  assert.equal(delta.picture, true);
  assert.equal(delta.key, false);
  assert.equal(annexBCodec(Uint8Array.of(0, 0, 1, 0x67)), null);
});
