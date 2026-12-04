<script lang="ts">
  import type { DashboardInferenceKind, DashboardProviderInfo } from "@nl-types";
  import Panel from "$lib/components/common/Panel.svelte";
  import StatusPill from "$lib/components/common/StatusPill.svelte";
  import { catalog } from "$lib/state/catalog.svelte";

  /** The runtime at a glance: every provider by inference kind, configured ones named, the rest counted. */
  type Group = { kind: DashboardInferenceKind; label: string; items: DashboardProviderInfo[] };

  const GROUPS: Array<{ kind: DashboardInferenceKind; label: string }> = [
    { kind: "generate", label: "Generate · Stream" },
    { kind: "decide", label: "Decide" },
    { kind: "transcribe", label: "Transcribe" },
    { kind: "embed", label: "Embed" },
  ];

  const groups = $derived<Group[]>(
    GROUPS.map((g) => ({ ...g, items: catalog.providers.filter((p) => p.kinds.includes(g.kind)) })),
  );
  const live = $derived(catalog.providers.filter((p) => p.health === "live").length);
  const degraded = $derived(
    catalog.providers.filter((p) => p.health === "degraded" || p.health === "down").length,
  );
  const off = $derived(catalog.providers.filter((p) => !p.configured).length);

  /** The pill stays short (a status word, plus a status code when the note starts with one); the note itself goes on the meta line. */
  function pill(p: DashboardProviderInfo): {
    tone: "ok" | "warn" | "err" | "neutral";
    label: string;
    detail?: string;
  } {
    const code = p.note?.match(/^\d{3}\b/)?.[0];
    switch (p.health) {
      case "live":
        return { tone: "ok", label: "Live" };
      case "degraded":
        return { tone: "warn", label: "Degraded", detail: code };
      case "down":
        return { tone: "err", label: "Down", detail: code };
      case "unconfigured":
        return { tone: "neutral", label: "No key" };
      default:
        return { tone: "neutral", label: "Unknown" };
    }
  }

  function meta(p: DashboardProviderInfo): string {
    const parts: string[] = [];
    if (p.health === "degraded" || p.health === "down") {
      if (p.note) parts.push(p.note);
    } else if (p.defaultModel) {
      parts.push(p.defaultModel);
    }
    if (p.ownKey) parts.push("your key");
    return parts.join(" · ");
  }
</script>

<Panel
  title="Providers"
  hint={catalog.data ? `${live} live · ${degraded} degraded · ${off} without a key` : undefined}
  flush={true}
>
  {#snippet actions()}
    <a href="/settings#keys">Add a key →</a>
  {/snippet}

  {#if catalog.loading && !catalog.data}
    <div class="grid" aria-busy="true">
      {#each GROUPS as g (g.kind)}
        <div class="col">
          <div class="kind">{g.label}</div>
          <div class="skeleton"></div>
          <div class="skeleton short"></div>
        </div>
      {/each}
    </div>
  {:else if catalog.error}
    <p class="error">Couldn't load the provider roster: {catalog.error}</p>
  {:else}
    <div class="grid">
      {#each groups as g (g.kind)}
        {@const configured = g.items.filter((p) => p.configured)}
        {@const rest = g.items.length - configured.length}
        <div class="col">
          <div class="kind"><span>{g.label}</span><span class="count">{g.items.length}</span></div>
          {#each configured as p (p.id)}
            {@const s = pill(p)}
            {@const m = meta(p)}
            <div class="row">
              <span class="name">{p.name}</span>
              <StatusPill tone={s.tone} label={s.label} detail={s.detail} />
              {#if m}<span
                  class="meta"
                  class:meta--warn={s.tone === "warn" || s.tone === "err"}
                  title={m}>{m}</span
                >{/if}
            </div>
          {/each}
          {#if configured.length === 0}
            <p class="none">Nothing configured for this kind.</p>
          {/if}
          {#if rest > 0}
            <a class="more" href="/settings#keys"
              ><i class="ring" aria-hidden="true"></i>+{rest} more without a key</a
            >
          {/if}
        </div>
      {/each}
    </div>
  {/if}
</Panel>

<style>
  .grid {
    display: grid;
    grid-template-columns: 1.4fr 1fr 1fr 1.1fr;
    padding: 0 var(--nl-space-2) var(--nl-space-2);
  }
  .col {
    display: flex;
    flex-direction: column;
    min-width: 0;
    padding: var(--nl-space-2) var(--nl-space-3);
  }
  .col + .col {
    border-left: 1px solid var(--nl-line);
  }
  .kind {
    display: flex;
    justify-content: space-between;
    padding-bottom: var(--nl-space-2);
    color: var(--nl-ink-2);
    font-size: var(--nl-text-xs);
    font-weight: var(--nl-weight-medium);
  }
  .count {
    color: var(--nl-ink-3);
    font-variant-numeric: tabular-nums;
  }
  /* Name and pill share a line while they fit; in a narrow column the pill wraps under the name instead of eating it. */
  .row {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    align-items: center;
    gap: var(--nl-space-1) var(--nl-space-2);
    padding: var(--nl-space-2) 0;
  }
  .name {
    font-weight: var(--nl-weight-medium);
    white-space: nowrap;
  }
  .meta {
    flex-basis: 100%;
    color: var(--nl-ink-3);
    font-size: var(--nl-text-xs);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .meta--warn {
    color: var(--nl-warn-ink);
  }
  .none {
    color: var(--nl-ink-3);
    font-size: var(--nl-text-sm);
    padding: var(--nl-space-2) 0;
  }
  .more {
    display: inline-flex;
    align-items: center;
    gap: var(--nl-space-2);
    margin-top: auto;
    padding-top: var(--nl-space-3);
    border-top: 1px solid var(--nl-line);
    color: var(--nl-ink-2);
    font-size: var(--nl-text-xs);
    font-weight: var(--nl-weight-medium);
  }
  .ring {
    width: 8px;
    height: 8px;
    border-radius: 50%;
    border: 1.5px solid var(--nl-ink-3);
  }
  .error {
    padding: var(--nl-space-4) var(--nl-space-5);
    color: var(--nl-err-ink);
    font-size: var(--nl-text-sm);
  }
  .skeleton {
    height: 14px;
    margin: var(--nl-space-2) 0;
    border-radius: var(--nl-radius-xs);
    background: linear-gradient(
      90deg,
      var(--nl-surface-2) 25%,
      var(--nl-surface-3) 50%,
      var(--nl-surface-2) 75%
    );
    background-size: 200% 100%;
    animation: shimmer var(--nl-dur-ambient) linear infinite;
  }
  .skeleton.short {
    width: 60%;
  }
  @keyframes shimmer {
    to {
      background-position: -200% 0;
    }
  }
  @media (max-width: 1100px) {
    .grid {
      grid-template-columns: 1fr 1fr;
    }
    .col:nth-child(3) {
      border-left: 0;
    }
    .col:nth-child(n + 3) {
      border-top: 1px solid var(--nl-line);
    }
  }
  @media (max-width: 560px) {
    .grid {
      grid-template-columns: 1fr;
    }
    .col + .col {
      border-left: 0;
      border-top: 1px solid var(--nl-line);
    }
  }
</style>
