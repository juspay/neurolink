/**
 * AsyncLocalStorage for scopes that belong to one object or one call.
 *
 * Before Node 24, an AsyncLocalStorage that has run stays in a process-wide
 * list until `disable()`, and every later async resource carries a property
 * for it. One per NeuroLink instance or per turn therefore grows without
 * bound, so all of them share this single storage, keyed by their owner.
 */

import { AsyncLocalStorage } from "node:async_hooks";

const shared = new AsyncLocalStorage<ReadonlyMap<object, unknown>>();

export class ScopedStorage<T> {
  run<R>(value: T, callback: () => R): R {
    return shared.run(new Map(shared.getStore()).set(this, value), callback);
  }

  getStore(): T | undefined {
    return shared.getStore()?.get(this) as T | undefined;
  }
}
