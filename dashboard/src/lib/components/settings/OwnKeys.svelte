<script lang="ts">
  import type { DashboardCustomEndpoint, DashboardUserKey } from "@nl-types";
  import { onMount } from "svelte";
  import { Button, Input, Select } from "@juspay/svelte-ui-components";
  import Notice from "$lib/components/common/Notice.svelte";
  import StatusPill from "$lib/components/common/StatusPill.svelte";
  import {
    describeError,
    endpoints as endpointsApi,
    keys as keysApi,
    providerModels as modelsApi,
  } from "$lib/api";
  import { activeProviders } from "$lib/state/activeProviders.svelte";
  import { catalog } from "$lib/state/catalog.svelte";
  import { session } from "$lib/state/session.svelte";
  import { hasDailyLimit } from "$lib/utils/budget";
  import { formatRelative } from "$lib/utils/format";

  /**
   * Bring your own: a key for any provider the package knows (with a base URL for the ones that take
   * one: a gateway, a local runtime, an OpenAI-compatible endpoint), and custom OpenAI-compatible
   * endpoints of your own, each listed in the pickers as one of "Yours". Keys are stored encrypted on
   * the server, sent as per-request credentials, never budgeted, and never shown again (last four only).
   * A base URL on this server's own network (loopback, private, link-local) is refused unless you are an
   * operator.
   */
  const limited = $derived(hasDailyLimit(session.budget));

  let stored = $state<DashboardUserKey[]>([]);
  let loading = $state(true);
  let error = $state<string | null>(null);
  let notice = $state<string | null>(null);

  let provider = $state<string[]>([]);
  let apiKey = $state("");
  let baseURL = $state("");
  let saving = $state(false);

  let endpointName = $state("");
  let endpointURL = $state("");
  let endpointKey = $state("");
  let savingEndpoint = $state(false);
  let endpointError = $state<string | null>(null);

  /** The outcome of the last Check / Test of a stored key or endpoint, by provider id. */
  let checks = $state<Record<string, { ok: boolean; text: string }>>({});
  let checking = $state<string | null>(null);

  const ownKeys = $derived(stored.filter((k) => !k.provider.startsWith("custom:")));
  const customEndpoints = $derived(
    stored
      .filter((k) => k.provider.startsWith("custom:"))
      .map((k): DashboardCustomEndpoint => ({
        id: k.provider,
        slug: k.provider.slice("custom:".length),
        name: k.name ?? k.provider.slice("custom:".length),
        baseURL: k.baseURL ?? "",
        last4: k.last4,
        createdAt: k.createdAt,
      })),
  );

  const providerItems = $derived(
    catalog.providers
      .filter((p) => !p.custom)
      .map((p) => ({
        id: p.id,
        label: p.configured && p.origin === "server" ? `${p.name} · set up on the server` : p.name,
      })),
  );
  const chosen = $derived(provider[0] ? catalog.byId(provider[0]) : undefined);
  const takesBaseUrl = $derived(chosen?.acceptsBaseURL === true);
  /** A keyless provider (a local runtime, LiteLLM) is yours with your own base URL; the key is optional. */
  const keyless = $derived(chosen?.keyless === true);
  const canSave = $derived(
    provider.length === 1 &&
      !saving &&
      (keyless
        ? baseURL.trim().length > 0 && (apiKey.trim().length === 0 || apiKey.trim().length >= 4)
        : apiKey.trim().length >= 4),
  );
  const canSaveEndpoint = $derived(
    !savingEndpoint && endpointName.trim().length > 0 && endpointURL.trim().length > 0,
  );

  async function load(): Promise<void> {
    loading = true;
    error = null;
    try {
      stored = await keysApi.list();
    } catch (e) {
      error = describeError(e);
    } finally {
      loading = false;
    }
  }

  async function afterChange(): Promise<void> {
    await Promise.all([load(), session.refresh()]);
    await activeProviders.reload();
  }

  /** Ask the models route what the stored key or endpoint reaches; the same check the pickers use. */
  async function check(id: string): Promise<void> {
    checking = id;
    try {
      const result = await modelsApi.get(id);
      checks = {
        ...checks,
        [id]: result.available
          ? {
              ok: true,
              text:
                result.source === "live"
                  ? `Works: found ${result.models.length} model${result.models.length === 1 ? "" : "s"}.`
                  : "Offered without a live check: this provider cannot list its models.",
            }
          : { ok: false, text: `Not available: ${result.reason ?? "the check failed"}.` },
      };
    } catch (e) {
      checks = { ...checks, [id]: { ok: false, text: describeError(e) } };
    } finally {
      checking = null;
    }
  }

  async function save(): Promise<void> {
    const id = provider[0];
    if (!id || !canSave) return;
    saving = true;
    notice = null;
    error = null;
    try {
      const extra = takesBaseUrl && baseURL.trim() ? { baseURL: baseURL.trim() } : undefined;
      await keysApi.set({
        provider: id,
        apiKey: apiKey.trim(),
        ...(extra ? { extra } : {}),
      });
      notice = `Saved your ${catalog.byId(id)?.name ?? id} key. Calls to it ${limited ? "bypass the budget" : "run on your key"} from now on.`;
      apiKey = "";
      baseURL = "";
      provider = [];
      await afterChange();
      await check(id);
    } catch (e) {
      error = describeError(e);
    } finally {
      saving = false;
    }
  }

  async function saveEndpoint(): Promise<void> {
    if (!canSaveEndpoint) return;
    savingEndpoint = true;
    endpointError = null;
    notice = null;
    try {
      const saved = await endpointsApi.save({
        name: endpointName.trim(),
        baseURL: endpointURL.trim(),
        ...(endpointKey.trim() ? { apiKey: endpointKey.trim() } : {}),
      });
      notice = `Saved ${saved.name}. It is listed under "Yours" in every model picker.`;
      endpointName = "";
      endpointURL = "";
      endpointKey = "";
      await afterChange();
      await check(saved.id);
    } catch (e) {
      endpointError = describeError(e);
    } finally {
      savingEndpoint = false;
    }
  }

  async function remove(id: string): Promise<void> {
    error = null;
    try {
      if (id.startsWith("custom:")) await endpointsApi.remove(id.slice("custom:".length));
      else await keysApi.remove(id);
      const next = { ...checks };
      delete next[id];
      checks = next;
      await afterChange();
    } catch (e) {
      error = describeError(e);
    }
  }

  onMount(() => {
    void load();
    void activeProviders.load();
  });
</script>

{#snippet checkResult(id: string)}
  {#if checks[id]}
    <span class="keys__check" class:keys__check--bad={!checks[id]?.ok}>{checks[id]?.text}</span>
  {/if}
{/snippet}

<div class="keys" id="keys">
  <p class="keys__lead">
    Calls made with your own key or endpoint {limited
      ? "don't count against the daily house-key budget"
      : "are billed to you, not to the house keys"}. Keys are encrypted at rest and only ever sent
    to the provider; the browser never sees them again.
  </p>

  {#if error}<Notice tone="err">{error}</Notice>{/if}
  {#if notice}<Notice tone="ok">{notice}</Notice>{/if}

  <section class="keys__section" aria-label="Your provider keys">
    <h3 class="keys__title">A key for a known provider</h3>
    <form
      class="keys__form"
      onsubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <div class="keys__field">
        <span class="keys__label">Provider</span>
        <Select
          items={providerItems}
          bind:value={provider}
          placeholder="Choose a provider"
          searchable={true}
          ariaLabel="Provider"
        />
      </div>
      <div class="keys__field">
        <Input
          label={keyless ? "API key (optional)" : "API key"}
          bind:value={apiKey}
          dataType="password"
          placeholder="Paste the provider's key"
        />
      </div>
      {#if takesBaseUrl}
        <div class="keys__field">
          <Input
            label={keyless ? "Base URL" : "Base URL (optional)"}
            bind:value={baseURL}
            placeholder="https://gateway.example.com/v1"
            spellcheck={false}
          />
        </div>
      {/if}
      <div class="keys__field keys__field--submit">
        <Button text="Save key" type="submit" disabled={!canSave} loading={saving} />
      </div>
    </form>

    {#if !loading && ownKeys.length === 0}
      <p class="keys__none">
        No own keys yet — everything runs on the house keys{limited
          ? " within your daily allowance"
          : ""}.
      </p>
    {:else if ownKeys.length}
      <ul class="keys__list" aria-busy={loading}>
        {#each ownKeys as k (k.provider)}
          <li class="keys__item">
            <span class="keys__name">{catalog.byId(k.provider)?.name ?? k.provider}</span>
            {#if k.last4}<code class="keys__last4">••••{k.last4}</code>{/if}
            {#if k.baseURL}<code class="keys__url">{k.baseURL}</code>{/if}
            <span class="keys__when">added {formatRelative(k.createdAt)}</span>
            <Button
              text="Check"
              variant="ghost"
              size="sm"
              loading={checking === k.provider}
              onclick={() => void check(k.provider)}
            />
            <Button text="Remove" variant="ghost" size="sm" onclick={() => remove(k.provider)} />
            {@render checkResult(k.provider)}
          </li>
        {/each}
      </ul>
    {/if}
  </section>

  <section class="keys__section" aria-label="Your custom endpoints">
    <h3 class="keys__title">A custom OpenAI-compatible endpoint</h3>
    <p class="keys__hint">
      Any server that speaks the OpenAI chat API (vLLM, a LiteLLM of your own, a hosted gateway). It
      is listed as its own provider under "Yours"; its models come from its <code>/models</code>.
    </p>
    {#if endpointError}<Notice tone="err">{endpointError}</Notice>{/if}
    <form
      class="keys__form"
      onsubmit={(e) => {
        e.preventDefault();
        void saveEndpoint();
      }}
    >
      <div class="keys__field">
        <Input label="Name" bind:value={endpointName} placeholder="My vLLM" maxLength={64} />
      </div>
      <div class="keys__field">
        <Input
          label="Base URL"
          bind:value={endpointURL}
          placeholder="https://llm.example.com/v1"
          spellcheck={false}
        />
      </div>
      <div class="keys__field">
        <Input
          label="API key (optional)"
          bind:value={endpointKey}
          dataType="password"
          placeholder="Bearer token, if it needs one"
        />
      </div>
      <div class="keys__field keys__field--submit">
        <Button
          text="Save & test"
          type="submit"
          disabled={!canSaveEndpoint}
          loading={savingEndpoint}
        />
      </div>
    </form>

    {#if customEndpoints.length}
      <ul class="keys__list">
        {#each customEndpoints as endpoint (endpoint.id)}
          <li class="keys__item">
            <span class="keys__name">{endpoint.name}</span>
            <code class="keys__url">{endpoint.baseURL}</code>
            {#if endpoint.last4}<code class="keys__last4">••••{endpoint.last4}</code>{/if}
            <span class="keys__when">added {formatRelative(endpoint.createdAt)}</span>
            <Button
              text="Test"
              variant="ghost"
              size="sm"
              loading={checking === endpoint.id}
              onclick={() => void check(endpoint.id)}
            />
            <Button text="Remove" variant="ghost" size="sm" onclick={() => remove(endpoint.id)} />
            {@render checkResult(endpoint.id)}
          </li>
        {/each}
      </ul>
    {/if}
  </section>

  {#if activeProviders.checked.length}
    <section class="keys__section" aria-label="What the pickers offer">
      <h3 class="keys__title">What the pickers offer now</h3>
      <ul class="keys__list">
        {#each activeProviders.checked as c (c.info.id)}
          <li class="keys__item" class:keys__item--off={!c.models.available}>
            <span class="keys__name">{c.info.name}</span>
            <span class="keys__origin">{c.info.origin === "yours" ? "yours" : "server"}</span>
            {#if c.models.available}
              <StatusPill
                tone={c.models.verified ? "ok" : "neutral"}
                label={c.models.verified ? "Active" : "Unverified"}
                detail={c.models.source === "live"
                  ? `${c.models.models.length} models`
                  : "no live check"}
              />
            {:else}
              <StatusPill tone="err" label="Unavailable" detail={c.models.reason} />
            {/if}
          </li>
        {/each}
      </ul>
    </section>
  {/if}
</div>

<style>
  .keys {
    display: grid;
    gap: var(--nl-space-5);
  }
  .keys__lead,
  .keys__hint {
    color: var(--nl-ink-2);
    font-size: var(--nl-text-sm);
  }
  .keys__section {
    display: grid;
    gap: var(--nl-space-3);
  }
  .keys__title {
    color: var(--nl-ink-2);
    font-size: var(--nl-text-xs);
    font-weight: var(--nl-weight-semibold);
    letter-spacing: var(--nl-tracking-caps);
    text-transform: uppercase;
  }
  .keys__form {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
    gap: var(--nl-space-3);
    align-items: end;
    --input-width: 100%;
    --input-margin: 0;
    --select-width: 100%;
  }
  .keys__label {
    display: block;
    margin-bottom: var(--nl-space-1);
    color: var(--nl-ink-2);
    font-size: var(--nl-text-xs);
    font-weight: var(--nl-weight-medium);
  }
  .keys__field--submit {
    padding-bottom: 1px;
  }
  .keys__none {
    color: var(--nl-ink-3);
    font-size: var(--nl-text-sm);
  }
  .keys__list {
    list-style: none;
    padding: 0;
    border: 1px solid var(--nl-line);
    border-radius: var(--nl-radius-md);
  }
  .keys__item {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--nl-space-3);
    min-height: var(--nl-row-h);
    padding: var(--nl-space-1) var(--nl-space-2) var(--nl-space-1) var(--nl-space-4);
  }
  .keys__item + .keys__item {
    border-top: 1px solid var(--nl-line);
  }
  .keys__item--off {
    color: var(--nl-ink-3);
  }
  .keys__name {
    font-weight: var(--nl-weight-medium);
  }
  .keys__last4,
  .keys__url {
    color: var(--nl-ink-2);
    overflow-wrap: anywhere;
  }
  .keys__origin {
    color: var(--nl-ink-3);
    font-size: var(--nl-text-xs);
  }
  .keys__when {
    margin-left: auto;
    color: var(--nl-ink-3);
    font-size: var(--nl-text-xs);
  }
  .keys__check {
    flex-basis: 100%;
    color: var(--nl-ok-ink);
    font-size: var(--nl-text-xs);
  }
  .keys__check--bad {
    color: var(--nl-err-ink);
  }
</style>
