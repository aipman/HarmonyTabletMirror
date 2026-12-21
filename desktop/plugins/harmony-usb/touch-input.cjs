'use strict';

class TouchInput {
  #pending = [];
  #position = null;
  #draining = null;
  #failed = false;

  constructor(send, onError = () => {}) {
    this.send = send;
    this.onError = onError;
  }

  get pressed() { return this.#position !== null; }

  push(phase, x, y) {
    if (this.#failed || !['down', 'move', 'up'].includes(phase)) return false;
    if (phase === 'down') {
      if (this.#position || this.#pending.length >= 12) return false;
    } else if (!this.#position) {
      return false;
    }

    this.#position = phase === 'up' ? null : { x, y };
    if (phase === 'move' && this.#pending.at(-1)?.[0] === 'move') this.#pending.pop();
    this.#pending.push([phase, x, y]);
    if (!this.#draining) this.#draining = this.#drain();
    return true;
  }

  release() {
    if (this.#position) this.push('up', this.#position.x, this.#position.y);
  }

  async flush() {
    await this.#draining;
  }

  async #drain() {
    while (this.#pending.length) {
      try {
        await this.send(...this.#pending.shift());
      } catch (error) {
        this.#position = null;
        this.#pending.length = 0;
        this.#failed = true;
        this.onError(error);
      }
    }
    this.#draining = null;
  }
}

module.exports = { TouchInput };
