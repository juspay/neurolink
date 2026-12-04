import type { DashboardPage } from "@nl-types";
import { describeError } from "$lib/api";

/** How a list asks for one page: `cursor` is undefined for the first. */
export type PageFetcher<T> = (cursor: string | undefined) => Promise<DashboardPage<T>>;

/**
 * A cursor-paginated list as a page renders it: the items loaded so far, whether more follow, and
 * the two loading states (the first page replaces, `more()` appends). Every list that can grow uses
 * this with `LoadMore`, so paging looks and behaves the same everywhere. A reload while a page is in
 * flight wins: the stale answer is dropped.
 */
export class PagedList<T> {
  items = $state<T[]>([]);
  nextCursor = $state<string | undefined>(undefined);
  /** The first page is loading (nothing shown yet, or a reload). */
  loading = $state(false);
  /** A further page is loading. */
  loadingMore = $state(false);
  /** Set when the first page failed; a failed further page sets `moreError` and keeps what was shown. */
  error = $state<string | null>(null);
  moreError = $state<string | null>(null);
  /** True once a first page has answered. */
  loaded = $state(false);

  readonly hasMore = $derived(this.nextCursor !== undefined);

  private fetchPage: PageFetcher<T>;
  private request = 0;

  constructor(fetchPage: PageFetcher<T>) {
    this.fetchPage = fetchPage;
  }

  /** Point the list at another query (a filter or search changed) and load its first page. */
  async reset(fetchPage: PageFetcher<T>): Promise<void> {
    this.fetchPage = fetchPage;
    await this.reload();
  }

  async reload(): Promise<void> {
    const n = ++this.request;
    this.loading = true;
    this.error = null;
    this.moreError = null;
    try {
      const page = await this.fetchPage(undefined);
      if (n !== this.request) return;
      this.items = page.items;
      this.nextCursor = page.nextCursor;
      this.loaded = true;
    } catch (e) {
      if (n !== this.request) return;
      this.error = describeError(e);
    } finally {
      if (n === this.request) this.loading = false;
    }
  }

  async more(): Promise<void> {
    const cursor = this.nextCursor;
    if (cursor === undefined || this.loadingMore) return;
    const n = this.request;
    this.loadingMore = true;
    this.moreError = null;
    try {
      const page = await this.fetchPage(cursor);
      if (n !== this.request) return;
      this.items = [...this.items, ...page.items];
      this.nextCursor = page.nextCursor;
    } catch (e) {
      if (n === this.request) this.moreError = describeError(e);
    } finally {
      this.loadingMore = false;
    }
  }

  /** Drop one item locally (after a delete) without refetching. */
  remove(match: (item: T) => boolean): void {
    this.items = this.items.filter((item) => !match(item));
  }
}
