import type { DashboardCatalog, DashboardInferenceKind, DashboardProviderInfo } from "@nl-types";
import { catalog as catalogApi, describeError } from "$lib/api";

/** The provider roster, loaded once per sign-in and shared by every surface that offers a provider choice. */
class CatalogStore {
  data = $state<DashboardCatalog | null>(null);
  loading = $state(false);
  error = $state<string | null>(null);

  readonly providers = $derived(this.data?.providers ?? []);
  readonly configured = $derived(this.providers.filter((p) => p.configured));

  private pending: Promise<void> | null = null;

  /** Load once; a caller that arrives while a load is in flight waits for that load. */
  async load(force = false): Promise<void> {
    if (this.pending) return this.pending;
    if (this.data && !force) return;
    this.loading = true;
    this.error = null;
    this.pending = (async () => {
      try {
        this.data = await catalogApi.get();
      } catch (error) {
        this.error = describeError(error);
      } finally {
        this.loading = false;
        this.pending = null;
      }
    })();
    return this.pending;
  }

  forKind(kind: DashboardInferenceKind): DashboardProviderInfo[] {
    return this.providers.filter((p) => p.kinds.includes(kind));
  }

  byId(id: string): DashboardProviderInfo | undefined {
    return this.providers.find((p) => p.id === id);
  }
}

export const catalog = new CatalogStore();
