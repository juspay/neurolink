import { describeError } from "$lib/api";
import { isForbidden } from "$lib/api/admin";

/**
 * One server answer a section renders, reloaded when its input changes (an analytics range). A newer
 * load wins over an older one still in flight; a 403 is kept apart from other failures so the page can
 * show "Operators only" instead of an error.
 */
export class Resource<A, T> {
  data = $state<T | null>(null);
  loading = $state(false);
  error = $state<string | null>(null);
  forbidden = $state(false);

  private readonly fetchFor: (input: A) => Promise<T>;
  private request = 0;

  constructor(fetchFor: (input: A) => Promise<T>) {
    this.fetchFor = fetchFor;
  }

  async load(input: A): Promise<void> {
    const n = ++this.request;
    this.loading = true;
    this.error = null;
    try {
      const next = await this.fetchFor(input);
      if (n === this.request) this.data = next;
    } catch (e) {
      if (n !== this.request) return;
      if (isForbidden(e)) this.forbidden = true;
      else this.error = describeError(e);
    } finally {
      if (n === this.request) this.loading = false;
    }
  }
}
