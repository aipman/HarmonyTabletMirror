'use strict';

const { runHdc } = require('./transport.cjs');

const hour = 3_600_000;
const renewInterval = hour / 2;
const disabled = { enabled: false, status: 'disabled' };
const unavailable = { enabled: false, status: 'unavailable' };
const restoreFailed = { enabled: true, status: 'restore_failed' };

class KeepAwakeSession {
  #shell;
  #onState;
  #timer;
  #owned;
  #started;
  #pending = Promise.resolve();
  #closing;

  constructor({ hdcPath, deviceId, onState }, { run = runHdc } = {}) {
    this.#shell = (...args) => run(hdcPath, ['-t', deviceId, 'shell', ...args]);
    this.#onState = onState;
  }

  async #read() {
    const output = await this.#shell('hidumper', '-s', 'PowerManagerService', '-a', '-s');
    const timeout = Number(/\bScreenOffTime:\s*Timeout\s*=\s*(-?\d+)ms\b/.exec(output)?.[1]);
    const override = /\bOverrideTimeout\b/.test(output)
      ? Number(/\bOverrideTimeout\s*=\s*(\d+)ms\b/.exec(output)?.[1]) : undefined;
    if (!Number.isSafeInteger(timeout) ||
        (override !== undefined && (!Number.isSafeInteger(override) || override <= 0))) {
      throw new Error('Unsupported screen timeout');
    }
    return { timeout, override };
  }

  async #enable() {
    const { timeout, override } = await this.#read();
    if (this.#closing) return disabled;
    this.#started ??= Date.now();
    // Some devices count inactivity from the last real input. Extending the
    // deadline also keeps an unattended test alive without injecting input.
    const elapsed = Math.max(0, Date.now() - this.#started);
    const target = hour + Math.floor(elapsed / renewInterval) * renewInterval;
    if (override !== this.#owned) {
      this.#owned = undefined;
      return override >= target ? { enabled: true, status: 'preserved', timeoutMs: override } : unavailable;
    }
    if (timeout <= 0 || timeout >= target) {
      if (this.#owned !== undefined && (await this.#disable()).status === 'restore_failed') return restoreFailed;
      if (timeout <= 0) return unavailable;
      this.#renew();
      return { enabled: true, status: 'preserved', timeoutMs: timeout };
    }
    if (target > 0x7fffffff) return unavailable;
    if (override === undefined || override < target) {
      const receipt = await this.#shell('power-shell', 'timeout', '-o', String(target));
      if (Number(/\bOverride screen off time to (\d+)\b/.exec(receipt)?.[1]) !== target) return unavailable;
      this.#owned = target;
      const applied = (await this.#read()).override;
      if (applied !== target) {
        this.#owned = applied === override ? override : undefined;
        return unavailable;
      }
    }
    this.#renew();
    return { enabled: true, status: 'enabled', timeoutMs: this.#owned };
  }

  #renew() {
    if (this.#closing) return;
    this.#timer = setTimeout(() => this.setEnabled(true), renewInterval);
    this.#timer.unref();
  }

  async #disable() {
    if (this.#owned !== undefined && (await this.#read()).override === this.#owned) {
      await this.#shell('power-shell', 'timeout', '-r');
      if ((await this.#read()).override === this.#owned) return restoreFailed;
    }
    this.#owned = undefined;
    return disabled;
  }

  setEnabled(enabled) {
    if (this.#closing) return this.#closing;
    // Serialize toggles and cleanup with any in-flight HDC command.
    this.#pending = this.#pending.then(async () => {
      clearTimeout(this.#timer);
      if (enabled && this.#closing) return disabled;
      if (!enabled) this.#started = undefined;
      let state;
      try {
        state = enabled ? await this.#enable() : await this.#disable();
      } catch {
        state = enabled ? unavailable : restoreFailed;
      }
      if (!this.#closing || !enabled) {
        try { this.#onState?.(state); }
        catch (error) { console.error('Unable to report keep-awake state:', error.message); }
      }
      return state;
    });
    return this.#pending;
  }

  stop() {
    this.#closing ??= this.setEnabled(false);
    return this.#closing;
  }
}

module.exports = { KeepAwakeSession };
