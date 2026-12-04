<script lang="ts">
  import type { DashboardAgent } from "@nl-types";
  import { onMount } from "svelte";
  import { Button, KeyValue, MarkdownText, Shimmer } from "@juspay/svelte-ui-components";
  import AppIcon from "$lib/components/common/AppIcon.svelte";
  import Notice from "$lib/components/common/Notice.svelte";
  import RawJson from "$lib/components/common/RawJson.svelte";
  import ShowAsCode from "$lib/components/common/ShowAsCode.svelte";
  import StatusPill from "$lib/components/common/StatusPill.svelte";
  import { describeError } from "$lib/api";
  import {
    skillLabel,
    skills as skillsApi,
    type SkillDefinition,
    type SkillIndexItem,
  } from "$lib/api/skills";
  import { preferences } from "$lib/state/preferences.svelte";
  import { formatRelative } from "$lib/utils/format";
  import { formatBytes, skillCliCode, skillSdkCode } from "./skillCode";

  /**
   * One skill: what it is for, the instructions the model follows when it loads it, the files it carries,
   * the saved agents that use it, and the two ways to put it to work (a chat turn or a new agent).
   */
  type Props = {
    item: SkillIndexItem;
    agents: DashboardAgent[];
    agentsLoading: boolean;
    agentsError: string | null;
    onclose: () => void;
  };
  let { item, agents, agentsLoading, agentsError, onclose }: Props = $props();

  let skill = $state<SkillDefinition | null>(null);
  let loading = $state(true);
  let error = $state<string | null>(null);
  let heading = $state<HTMLHeadingElement | undefined>(undefined);

  async function load(signal?: AbortSignal): Promise<void> {
    loading = true;
    error = null;
    try {
      skill = await skillsApi.get(item.id || item.name, signal);
    } catch (e) {
      if (!(e instanceof DOMException && e.name === "AbortError")) error = describeError(e);
    } finally {
      loading = false;
    }
  }

  onMount(() => {
    heading?.focus();
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  });

  const shown = $derived<SkillIndexItem>(skill ?? item);
  const resources = $derived(shown.resources ?? []);
  const usedBy = $derived(
    agents.filter((a) => a.skills.includes(item.name) || a.skills.includes(item.id)),
  );
  const deprecated = $derived(shown.status === "deprecated");
  const facts = $derived([
    {
      label: "Scope",
      value:
        shown.scope === "scoped"
          ? `Scoped · ${(shown.scopeIds ?? []).join(", ") || "no scope ids"}`
          : "Global · every call",
    },
    { label: "Version", value: shown.version !== undefined ? `v${shown.version}` : null },
    { label: "Tags", value: (shown.tags ?? []).join(", ") },
    { label: "Updated", value: formatRelative(shown.updatedAt) },
    { label: "Created", value: formatRelative(shown.createdAt) },
    { label: "Id", value: shown.id },
  ]);
  const query = $derived(encodeURIComponent(item.name));
</script>

<section class="detail">
  <header class="detail__head">
    <div class="detail__title">
      <h2 class="detail__name" tabindex="-1" bind:this={heading}>{skillLabel(shown)}</h2>
      <code class="detail__id">{shown.name}</code>
    </div>
    <button class="detail__close" type="button" onclick={onclose} aria-label="Close skill details"
      ><AppIcon name="x" size={16} /></button
    >
  </header>

  <div class="detail__pills">
    {#if deprecated}<StatusPill tone="warn" label="Deprecated" />{:else}<StatusPill
        tone="ok"
        label="Active"
      />{/if}
    <StatusPill tone="neutral" label={shown.scope === "scoped" ? "Scoped" : "Global"} />
  </div>

  {#if shown.description}
    <p class="detail__desc">{shown.description}</p>
  {/if}

  <div class="detail__actions">
    <Button text="Use in chat" size="sm" href="/chat?skill={query}" disabled={deprecated}>
      {#snippet icon()}<AppIcon name="chat" size={16} />{/snippet}
    </Button>
    <Button text="Add to agent" size="sm" variant="secondary" href="/agents/new?skill={query}">
      {#snippet icon()}<AppIcon name="agents" size={16} />{/snippet}
    </Button>
  </div>

  <div class="block">
    <h3 class="block__title">Details</h3>
    <KeyValue items={facts} columns={1} layout="horizontal" size="sm" />
  </div>

  <div class="block">
    <h3 class="block__title">Instructions</h3>
    {#if !preferences.developerMode}
      <p class="muted">
        What the model follows once it loads this skill. Until then only the name and description
        are in its context.
      </p>
    {/if}
    {#if error}
      <Notice tone="err" title="Couldn't load the instructions."
        >{error}
        {#snippet action()}<Button
            text="Retry"
            variant="ghost"
            size="sm"
            onclick={() => void load()}
          />{/snippet}
      </Notice>
    {:else if loading}
      <div class="skeleton" aria-busy="true"><Shimmer /><Shimmer /><Shimmer /></div>
    {:else if skill?.instructions?.trim()}
      <div class="instructions"><MarkdownText markdown={skill.instructions} /></div>
    {:else}
      <p class="muted">This skill has no instructions body.</p>
    {/if}
  </div>

  <div class="block">
    <h3 class="block__title">Files</h3>
    {#if resources.length}
      <ul class="files">
        {#each resources as file (file.path)}
          <li class="files__row">
            <code>{file.path}</code><span class="files__size">{formatBytes(file.size)}</span>
          </li>
        {/each}
      </ul>
      <p class="muted">
        The model reads these on demand with <code>read_skill_resource</code>; the server has no
        route to preview them here yet.
      </p>
    {:else}
      <p class="muted">No bundled files.</p>
    {/if}
  </div>

  <div class="block">
    <h3 class="block__title">Used by agents</h3>
    {#if agentsError}
      <Notice tone="warn" title="Couldn't load your agents.">{agentsError}</Notice>
    {:else if agentsLoading}
      <div class="skeleton" aria-busy="true"><Shimmer /></div>
    {:else if usedBy.length}
      <ul class="agents">
        {#each usedBy as agent (agent.id)}
          <li>
            <a href="/agents/{encodeURIComponent(agent.id)}"
              ><AppIcon name="agents" size={14} />{agent.name}</a
            >
          </li>
        {/each}
      </ul>
    {:else}
      <p class="muted">None of your saved agents use this skill.</p>
    {/if}
  </div>

  <div class="block block--code">
    <ShowAsCode sdk={skillSdkCode(item.name)} cli={skillCliCode(item.name)} />
  </div>

  {#if preferences.developerMode && skill}
    <RawJson label="skill" value={skill} />
  {/if}
</section>

<style>
  .detail {
    display: grid;
    gap: var(--nl-space-5);
    align-content: start;
    min-width: 0;
  }
  .detail__head {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: var(--nl-space-3);
  }
  .detail__title {
    display: grid;
    gap: var(--nl-space-1);
    min-width: 0;
  }
  .detail__name {
    font-size: var(--nl-text-md);
    overflow-wrap: anywhere;
  }
  .detail__name:focus-visible {
    outline-offset: 4px;
  }
  .detail__id {
    color: var(--nl-ink-3);
    font-family: var(--nl-font-mono);
    font-size: var(--nl-text-xs);
    overflow-wrap: anywhere;
  }
  .detail__close {
    display: grid;
    place-items: center;
    flex: none;
    width: 28px;
    height: 28px;
    border: 0;
    border-radius: var(--nl-radius-sm);
    background: transparent;
    color: var(--nl-ink-2);
  }
  .detail__close:hover {
    background: var(--nl-surface-2);
    color: var(--nl-ink);
  }
  .detail__pills,
  .detail__actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--nl-space-2);
  }
  .detail__pills {
    margin-top: calc(-1 * var(--nl-space-3));
  }
  .detail__desc {
    color: var(--nl-ink-2);
    font-size: var(--nl-text-sm);
  }
  .block {
    display: grid;
    gap: var(--nl-space-3);
    padding-top: var(--nl-space-4);
    border-top: 1px solid var(--nl-line);
    min-width: 0;
    --keyvalue-value-size: var(--nl-text-sm);
    --keyvalue-label-size: var(--nl-text-sm);
    --keyvalue-label-width: 32%;
    --keyvalue-row-gap: var(--nl-space-2);
  }
  .block--code {
    justify-items: start;
  }
  .block__title {
    color: var(--nl-ink-2);
    font-size: var(--nl-text-xs);
    font-weight: var(--nl-weight-medium);
    letter-spacing: var(--nl-tracking-caps);
    text-transform: uppercase;
  }
  .muted {
    color: var(--nl-ink-3);
    font-size: var(--nl-text-sm);
  }
  .muted code,
  .files code {
    font-family: var(--nl-font-mono);
    font-size: var(--nl-text-xs);
  }
  .instructions {
    padding: var(--nl-space-3) var(--nl-space-4);
    background: var(--nl-surface-2);
    border: 1px solid var(--nl-line);
    border-radius: var(--nl-radius-md);
    font-size: var(--nl-text-sm);
    overflow-wrap: anywhere;
  }
  .files,
  .agents {
    list-style: none;
    margin: 0;
    padding: 0;
    display: grid;
    gap: var(--nl-space-2);
  }
  .files__row {
    display: flex;
    justify-content: space-between;
    gap: var(--nl-space-3);
    min-width: 0;
  }
  .files__row code {
    overflow-wrap: anywhere;
    color: var(--nl-ink);
  }
  .files__size {
    flex: none;
    color: var(--nl-ink-3);
    font-size: var(--nl-text-xs);
    font-variant-numeric: tabular-nums;
  }
  .agents a {
    display: inline-flex;
    align-items: center;
    gap: var(--nl-space-2);
    color: var(--nl-accent-soft-ink);
    font-size: var(--nl-text-sm);
    font-weight: var(--nl-weight-medium);
  }
  .skeleton {
    display: grid;
    gap: var(--nl-space-3);
    --shimmer-height: 14px;
    --shimmer-width: 100%;
    --shimmer-border-radius: var(--nl-radius-xs);
    --shimmer-background: var(--nl-surface-2);
    --shimmer-highlight: var(--nl-surface-3);
    --shimmer-duration: var(--nl-dur-ambient);
  }
</style>
