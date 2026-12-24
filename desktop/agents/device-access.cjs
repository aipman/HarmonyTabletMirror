'use strict';

// The desktop has one live mirror. A session can start a new turn while a
// previous turn's background run is still draining, so compare turn identity.
function createDeviceAccess(onChange = () => {}) {
  let active;

  function busy(turn) {
    return !!active && active.turn !== turn;
  }

  function releaseIfDone(record) {
    if (active !== record || !record.finished || record.pending) return;
    active = undefined;
    onChange(null);
  }

  function acquire(sessionId, turn) {
    if (busy(turn)) return null;
    const record = active ?? { turn, pending: 0, finished: false };
    record.pending++;
    if (!active) {
      active = record;
      onChange(sessionId);
    }
    return () => {
      record.pending--;
      releaseIfDone(record);
    };
  }

  function finish(turn) {
    if (!active || active.turn !== turn) return;
    active.finished = true;
    releaseIfDone(active);
  }

  return { acquire, busy, finish, ownerProvider: () => active?.turn.provider };
}

module.exports = { createDeviceAccess };
