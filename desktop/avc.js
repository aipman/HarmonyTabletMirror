'use strict';

function inspectAnnexB(data) {
  const result = { sps: null, pps: null, picture: false, key: false };
  let offset = -1;
  let prefixLength = 0;
  let zeros = 0;
  function readUnit(end) {
    if (offset < 0 || end <= offset + prefixLength) return;
    const type = data[offset + prefixLength] & 31;
    if (type >= 1 && type <= 5) result.picture = true;
    if (type === 5) result.key = true;
    if (type === 7) result.sps = data.slice(offset, end);
    if (type === 8) result.pps = data.slice(offset, end);
  }

  for (let index = 0; index < data.length; index++) {
    if (data[index] === 1 && zeros >= 2) {
      readUnit(index - zeros);
      prefixLength = zeros >= 3 ? 4 : 3;
      offset = index + 1 - prefixLength;
    }
    zeros = data[index] === 0 ? zeros + 1 : 0;
  }
  readUnit(data.length);
  return result;
}

function annexBCodec(sps) {
  if (!sps) return null;
  const offset = sps[2] === 1 ? 3 : 4;
  if (sps.length < offset + 4) return null;
  const profile = Array.from(sps.subarray(offset + 1, offset + 4), value =>
    value.toString(16).padStart(2, '0')
  ).join('');
  return 'avc1.' + profile;
}

if (typeof module === 'object') module.exports = { inspectAnnexB, annexBCodec };
