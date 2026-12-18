/** In-memory stand-in for the ioredis calls the services make (no expiry). */
export class FakeRedis {
  store = new Map<string, string>();
  get(key: string) {
    return Promise.resolve(this.store.get(key) ?? null);
  }
  set(key: string, value: unknown, ...options: unknown[]) {
    if (options.includes('NX') && this.store.has(key)) {
      return Promise.resolve(null);
    }
    this.store.set(key, String(value));
    return Promise.resolve('OK');
  }
  incr(key: string) {
    const next = Number(this.store.get(key) ?? 0) + 1;
    this.store.set(key, String(next));
    return Promise.resolve(next);
  }
  expire() {
    return Promise.resolve(1);
  }
  del(...keys: string[]) {
    return Promise.resolve(keys.filter((key) => this.store.delete(key)).length);
  }
}
