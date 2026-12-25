'use strict';

const { setTimeout: delay } = require('node:timers/promises');
const { TouchInput } = require('./touch-input.cjs');

class TouchRecovery {
  #record;
  #work;
  #shutdown;
  #stalledDaemon;
  #controller = new AbortController();

  constructor({ create, onState, wait = (ms, options) => delay(ms, undefined, options) }) {
    this.create = create;
    this.onState = onState;
    this.wait = wait;
  }

  get live() { return this.#record?.input ? this.#record.live : null; }
  get input() { return this.#record?.input ?? null; }
  get stalledDaemon() { return this.#stalledDaemon; }

  start(stalledDaemon) {
    if (this.#controller.signal.aborted || this.live) return Promise.resolve();
    return this.#begin(undefined, stalledDaemon === this.#stalledDaemon ? stalledDaemon : undefined);
  }

  stop() {
    if (!this.#shutdown) {
      this.#controller.abort();
      this.#stalledDaemon = undefined;
      const previous = this.#record;
      this.#record = null;
      this.#shutdown = (async () => {
        const cleanup = await Promise.allSettled([this.#work, this.#close(previous)]);
        const failure = cleanup.find(result => result.status === 'rejected');
        if (failure) throw failure.reason;
      })();
    }
    return this.#shutdown;
  }

  #close(record) {
    if (!record) return;
    if (!record.cleanup) {
      record.cleanup = (async () => {
        record.input?.release();
        try {
          await record.input?.flush();
        } finally {
          await record.live.stop();
        }
      })();
    }
    return record.cleanup;
  }

  #begin(previous, stalledDaemon) {
    if (this.#work) return this.#work;
    this.#record = null;
    this.#stalledDaemon = undefined;
    this.onState({ ready: false, reconnecting: !!previous });
    this.#work = this.#open(previous, stalledDaemon).finally(() => { this.#work = null; });
    return this.#work;
  }

  #recover(record) {
    if (this.#controller.signal.aborted || this.#record !== record || !record.input) return;
    void this.#begin(record);
  }

  async #open(previous, stalledDaemon) {
    const { signal } = this.#controller;
    let lastError;
    try {
      await this.#close(previous)?.catch(error => { lastError = error; });
      // A confirmed restart is valid for one attempt only, never for an automatic retry.
      for (const [ms, restart] of [[0, stalledDaemon], [400], [1000]]) {
        if (signal.aborted) return;
        if (ms) await this.wait(ms, { signal });
        if (signal.aborted) return;
        const record = { live: this.create(() => this.#recover(record)) };
        this.#record = record;
        try {
          if (restart) await record.live.start(restart);
          else await record.live.start();
          if (signal.aborted) return;
          record.input = new TouchInput((...event) => record.live.send(...event), () => this.#recover(record));
          this.onState({ ready: true });
          return;
        } catch (error) {
          if (this.#record === record) this.#record = null;
          lastError = error;
          // LiveTouchSession.start already reports any errors from shutting down this attempt.
          await this.#close(record).catch(() => {});
          if (error.code === 'TOUCH_AGENT_UNAVAILABLE') break;
        }
      }
    } catch (error) {
      lastError = error;
    }
    if (signal.aborted) return;
    this.#stalledDaemon = lastError?.stalledDaemon;
    this.onState({
      ready: false, message: lastError?.message || '实时触控重连失败',
      ...(this.#stalledDaemon && { canRestart: true }),
    });
  }
}

module.exports = { TouchRecovery };
