import type { DashboardProviderInfo, DashboardProviderModels } from "@nl-types";
import { describeError, providerModels as modelsApi } from "$lib/api";
import { catalog } from "./catalog.svelte";

/**
 * Which text providers a picker may offer right now. The catalog says what is configured (house
 * environment or the user's own key or endpoint); this store asks the models route for each configured
 * text provider, which lists the models the provider itself reports for the key a call would use and
 * says whether it is available (a failed listing, a spent budget or a recent refusal makes it not).
 *
 * - `active`: configured and available, in picker order (the user's own first, then the server's).
 * - `refused`: configured, and the provider answered but refused this key (a spent budget, a refused
 *   key): shown disabled with the reason.
 * - `unreachable`: configured, but its listing failed: not offered, its reason listed beneath the picker.
 */
export type ProviderAvailability = {
  info: DashboardProviderInfo;
  models: DashboardProviderModels;
};

export type ProviderChoice = { provider: string; model?: string };

const TEXT_KIND = "generate";

function failed(reason: string): DashboardProviderModels {
  return { models: [], source: "none", available: false, verified: false, reason };
}

class ActiveProvidersStore {
  results = $state<Record<string, DashboardProviderModels>>({});
  loading = $state(false);
  loaded = $state(false);
  private inflight: Promise<void> | null = null;

  /** Configured text providers, the user's own first, then by name. */
  readonly configured = $derived(
    catalog.providers
      .filter((p) => p.configured && p.kinds.includes(TEXT_KIND))
      .sort(
        (a, b) =>
          Number(b.origin === "yours") - Number(a.origin === "yours") ||
          a.name.localeCompare(b.name),
      ),
  );

  readonly checked = $derived<ProviderAvailability[]>(
    this.configured.flatMap((info) => {
      const models = this.results[info.id];
      return models ? [{ info, models }] : [];
    }),
  );

  readonly active = $derived(this.checked.filter((c) => c.models.available));
  readonly refused = $derived(
    this.checked.filter(
      (c) => !c.models.available && (c.models.models.length > 0 || c.models.verified),
    ),
  );
  readonly unreachable = $derived(
    this.checked.filter(
      (c) => !c.models.available && c.models.models.length === 0 && !c.models.verified,
    ),
  );

  /** Ask the models route about every configured text provider; one check at a time per store. */
  async load(force = false): Promise<void> {
    await catalog.load();
    if (this.inflight) return this.inflight;
    if (this.loaded && !force) return;
    this.loading = true;
    this.inflight = (async () => {
      const ids = this.configured.map((p) => p.id);
      const settled = await Promise.allSettled(ids.map((id) => modelsApi.get(id)));
      const next: Record<string, DashboardProviderModels> = { ...this.results };
      settled.forEach((outcome, index) => {
        const id = ids[index];
        if (!id) return;
        next[id] =
          outcome.status === "fulfilled"
            ? outcome.value
            : failed(`its models could not be checked: ${describeError(outcome.reason)}`);
      });
      this.results = next;
      this.loaded = true;
    })();
    try {
      await this.inflight;
    } finally {
      this.inflight = null;
      this.loading = false;
    }
  }

  /** Re-check one provider (after a chat failure, or a new key). */
  async refresh(id: string): Promise<void> {
    try {
      const models = await modelsApi.get(id);
      this.results = { ...this.results, [id]: models };
    } catch (error) {
      this.results = {
        ...this.results,
        [id]: failed(`its models could not be checked: ${describeError(error)}`),
      };
    }
  }

  /** Forget everything, so the next `load()` re-reads the catalog and re-checks every provider. */
  async reload(): Promise<void> {
    this.loaded = false;
    await catalog.load(true);
    await this.load(true);
  }

  modelsOf(id: string | undefined): DashboardProviderModels | undefined {
    return id ? this.results[id] : undefined;
  }

  isActive(id: string | undefined): boolean {
    return id ? this.results[id]?.available === true : false;
  }

  /** The default choice: the first active provider that reports a model, with its default model. */
  firstChoice(): ProviderChoice | undefined {
    const withModel = this.active.find((c) => c.models.models.length > 0) ?? this.active[0];
    if (!withModel) return undefined;
    const model = withModel.models.defaultModel ?? withModel.models.models[0];
    return { provider: withModel.info.id, ...(model ? { model } : {}) };
  }
}

export const activeProviders = new ActiveProvidersStore();
