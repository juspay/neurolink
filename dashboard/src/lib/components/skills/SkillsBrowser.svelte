<script lang="ts">
  import type { DashboardAgent } from "@nl-types";
  import { onMount } from "svelte";
  import {
    Button,
    Input,
    Pill,
    Shimmer,
    Table,
    type TableColumn,
    type TableRow,
  } from "@juspay/svelte-ui-components";
  import AppIcon from "$lib/components/common/AppIcon.svelte";
  import EmptyPanel from "$lib/components/common/EmptyPanel.svelte";
  import Notice from "$lib/components/common/Notice.svelte";
  import Panel from "$lib/components/common/Panel.svelte";
  import SkillDetail from "./SkillDetail.svelte";
  import { agents as agentsApi, ApiError, describeError } from "$lib/api";
  import { skillLabel, skills as skillsApi, type SkillIndexItem } from "$lib/api/skills";

  /**
   * Every skill the server's SkillsManager holds, filtered as you type, with a detail panel beside the
   * table (a drawer under 1100px). `selected` is the skill's name, kept in the URL by the page.
   */
  type Props = { selected: string | null; onselect: (name: string | null) => void };
  let { selected, onselect }: Props = $props();

  let all = $state<SkillIndexItem[]>([]);
  let loading = $state(true);
  let error = $state<string | null>(null);
  let unavailable = $state(false);
  let query = $state("");

  let agents = $state<DashboardAgent[]>([]);
  let agentsLoading = $state(true);
  let agentsError = $state<string | null>(null);

  async function load(): Promise<void> {
    loading = true;
    error = null;
    unavailable = false;
    try {
      all = await skillsApi.list();
    } catch (e) {
      unavailable = e instanceof ApiError && e.status === 503;
      error = describeError(e);
    } finally {
      loading = false;
    }
  }

  async function loadAgents(): Promise<void> {
    agentsLoading = true;
    agentsError = null;
    try {
      agents = await agentsApi.all();
    } catch (e) {
      agentsError = describeError(e);
    } finally {
      agentsLoading = false;
    }
  }

  onMount(() => {
    void load();
    void loadAgents();
  });

  function matches(skill: SkillIndexItem, q: string): boolean {
    const haystack = [
      skill.name,
      skill.displayName ?? "",
      skill.description ?? "",
      ...(skill.tags ?? []),
      ...(skill.scopeIds ?? []),
    ]
      .join(" ")
      .toLowerCase();
    return q
      .toLowerCase()
      .split(/\s+/)
      .filter(Boolean)
      .every((word) => haystack.includes(word));
  }

  const visible = $derived(query.trim() ? all.filter((s) => matches(s, query.trim())) : all);

  function usageCount(skill: SkillIndexItem): number {
    return agents.filter((a) => a.skills.includes(skill.name) || a.skills.includes(skill.id))
      .length;
  }

  const selectedItem = $derived(
    selected ? all.find((s) => s.name === selected || s.id === selected) : undefined,
  );

  // Beside the detail panel the table keeps only what identifies a skill, so the description stays readable.
  const columns = $derived<TableColumn[]>([
    {
      id: "label",
      label: "Skill",
      type: "custom",
      cell: nameCell,
      width: selectedItem ? "40%" : "24%",
      getSortValue: (row) => String(row.label ?? ""),
    },
    { id: "description", label: "When it applies", type: "text" },
    ...(selectedItem
      ? []
      : ([
          { id: "scope", label: "Scope", type: "text", width: "110px" },
          { id: "tags", label: "Tags", type: "custom", cell: tagsCell, width: "240px" },
          { id: "agents", label: "Agents", type: "text", align: "right", width: "90px" },
        ] satisfies TableColumn[])),
  ]);

  const rows = $derived<TableRow[]>(
    visible.map((s) => ({
      name: s.name,
      label: skillLabel(s),
      description: s.description ?? "",
      scope: s.scope === "scoped" ? "Scoped" : "Global",
      tags: (s.tags ?? []).join(","),
      agents: agentsLoading || agentsError ? "—" : usageCount(s),
    })),
  );

  const countLabel = $derived.by(() => {
    if (loading || error) return "";
    if (query.trim()) return `${visible.length} of ${all.length} match`;
    const tagCount = new Set(all.flatMap((s) => s.tags ?? [])).size;
    return `${all.length} ${all.length === 1 ? "skill" : "skills"} · ${tagCount} tags`;
  });

  function open(index: number): void {
    const skill = visible[index];
    if (skill) onselect(skill.name);
  }
  function close(): void {
    onselect(null);
  }
</script>

{#snippet nameCell(row: TableRow)}
  <span class="cell-name">
    <span class="cell-name__label">{row.label}</span>
    <code class="cell-name__id">{row.name}</code>
  </span>
{/snippet}

{#snippet tagsCell(row: TableRow)}
  <span class="cell-tags">
    {#each String(row.tags ?? "")
      .split(",")
      .filter(Boolean) as tag (tag)}
      <Pill text={tag} tone="muted" />
    {/each}
  </span>
{/snippet}

<svelte:window onkeydown={(e) => e.key === "Escape" && selected !== null && close()} />

<div class="skills" class:skills--detail={selectedItem !== undefined}>
  <Panel flush={true}>
    <div class="toolbar">
      <div class="search">
        <Input
          value={query}
          placeholder="Search by name, description or tag"
          ariaLabel="Search skills"
          maxLength={200}
          oninput={(v: string) => (query = v)}
          disable={loading || error !== null}
        >
          {#snippet leftIcon()}<AppIcon name="search" size={16} />{/snippet}
        </Input>
      </div>
      <span class="count" aria-live="polite">{countLabel}</span>
    </div>

    {#if error}
      <div class="pad">
        {#if unavailable}
          <Notice tone="warn" title="Skills are off on this server.">
            {error} Chat and agents still work; models just have no skills to search.
          </Notice>
        {:else}
          <Notice tone="err" title="Couldn't load the skills.">
            {error}
            {#snippet action()}<Button
                text="Retry"
                variant="ghost"
                size="sm"
                onclick={() => void load()}
              />{/snippet}
          </Notice>
        {/if}
      </div>
    {:else if loading}
      <div class="skeleton" aria-busy="true" aria-label="Loading skills">
        <Shimmer /><Shimmer /><Shimmer /><Shimmer />
      </div>
    {:else if rows.length === 0}
      {#if query.trim()}
        <EmptyPanel
          icon="search"
          title={`Nothing matches “${query.trim()}”`}
          body="Search covers skill names, descriptions and tags. Try a shorter word."
        />
      {:else}
        <EmptyPanel
          icon="skills"
          title="No skills yet"
          body="Skills are instruction packs (SOPs, playbooks) the model finds with list_skills and loads with use_skill. Add .md or SKILL.md files to the server's skills directory and they appear here."
        />
      {/if}
    {:else}
      <div class="table">
        <Table
          {columns}
          {rows}
          caption="Skills available to models"
          onrowclick={(_rowIndex: number, _rowData: unknown, originalIndex: number) =>
            open(originalIndex)}
        />
      </div>
      <ul class="cards" aria-label="Skills">
        {#each visible as skill, i (skill.id)}
          <li>
            <button
              class="card"
              class:card--active={selectedItem?.id === skill.id}
              type="button"
              onclick={() => open(i)}
            >
              <span class="cell-name">
                <span class="cell-name__label">{skillLabel(skill)}</span>
                <code class="cell-name__id">{skill.name}</code>
              </span>
              {#if skill.description}<span class="card__desc">{skill.description}</span>{/if}
              <span class="card__meta">
                <span>{skill.scope === "scoped" ? "Scoped" : "Global"}</span>
                {#if !agentsLoading && !agentsError}<span
                    >{usageCount(skill)}
                    {usageCount(skill) === 1 ? "agent" : "agents"}</span
                  >{/if}
              </span>
              {#if skill.tags?.length}
                <span class="cell-tags">
                  {#each skill.tags as tag (tag)}<Pill text={tag} tone="muted" />{/each}
                </span>
              {/if}
            </button>
          </li>
        {/each}
      </ul>
    {/if}
  </Panel>

  <aside class="skills__aside" aria-label="Skill details" hidden={selectedItem === undefined}>
    {#if selectedItem}
      {#key selectedItem.id}
        <SkillDetail item={selectedItem} {agents} {agentsLoading} {agentsError} onclose={close} />
      {/key}
    {/if}
  </aside>
  <button
    class="skills__backdrop"
    type="button"
    tabindex="-1"
    aria-label="Close skill details"
    onclick={close}
  ></button>
</div>

<style>
  .skills {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: var(--nl-space-4);
    align-items: start;
  }
  .skills--detail {
    grid-template-columns: minmax(0, 1fr) minmax(340px, 440px);
  }
  .toolbar {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: var(--nl-space-2) var(--nl-space-4);
    padding: var(--nl-space-4) var(--nl-space-5) var(--nl-space-3);
    --input-width: 100%;
    --input-container-width: 100%;
    --input-margin: 0;
    --input-container-margin: 0;
  }
  .search {
    flex: 1 1 280px;
    min-width: 0;
  }
  .count {
    color: var(--nl-ink-3);
    font-size: var(--nl-text-xs);
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
  }
  .pad {
    padding: 0 var(--nl-space-5) var(--nl-space-5);
  }
  .table {
    --table-border: 0;
    --table-border-radius: 0;
    --table-header-font-size: var(--nl-text-xs);
    --table-content-font-size: var(--nl-text-sm);
  }
  .table :global(tbody tr) {
    cursor: pointer;
  }
  .cell-name {
    display: grid;
    gap: var(--nl-space-1);
    min-width: 0;
  }
  .cell-name__label {
    color: var(--nl-ink);
    font-weight: var(--nl-weight-medium);
  }
  .cell-name__id {
    color: var(--nl-ink-3);
    font-family: var(--nl-font-mono);
    font-size: var(--nl-text-xs);
    overflow-wrap: anywhere;
  }
  .cards {
    display: none;
    list-style: none;
    margin: 0;
    padding: 0 var(--nl-space-3) var(--nl-space-3);
    gap: var(--nl-space-2);
  }
  .card {
    display: grid;
    gap: var(--nl-space-2);
    width: 100%;
    padding: var(--nl-space-3);
    text-align: start;
    background: var(--nl-surface);
    border: 1px solid var(--nl-line);
    border-radius: var(--nl-radius-md);
    color: var(--nl-ink);
  }
  .card:hover,
  .card--active {
    background: var(--nl-surface-2);
  }
  .card__desc {
    color: var(--nl-ink-2);
    font-size: var(--nl-text-sm);
  }
  .card__meta {
    display: flex;
    gap: var(--nl-space-3);
    color: var(--nl-ink-3);
    font-size: var(--nl-text-xs);
  }
  .cell-tags {
    display: flex;
    flex-wrap: wrap;
    gap: var(--nl-space-1);
  }
  .skeleton {
    display: grid;
    gap: var(--nl-space-4);
    padding: var(--nl-space-2) var(--nl-space-5) var(--nl-space-5);
    --shimmer-height: 14px;
    --shimmer-width: 100%;
    --shimmer-border-radius: var(--nl-radius-xs);
    --shimmer-background: var(--nl-surface-2);
    --shimmer-highlight: var(--nl-surface-3);
    --shimmer-duration: var(--nl-dur-ambient);
  }
  .skills__aside {
    position: sticky;
    top: calc(var(--nl-topbar-h) + var(--nl-space-4));
    max-height: calc(100dvh - var(--nl-topbar-h) - var(--nl-space-8));
    overflow-y: auto;
    padding: var(--nl-space-4) var(--nl-space-5) var(--nl-space-5);
    background: var(--nl-surface);
    border: 1px solid var(--nl-line);
    border-radius: var(--nl-radius-lg);
    box-shadow: var(--nl-shadow-1);
  }
  .skills__backdrop {
    display: none;
  }
  @media (max-width: 1100px) {
    .skills--detail {
      grid-template-columns: minmax(0, 1fr);
    }
    .skills__aside {
      position: fixed;
      inset: 0 0 0 auto;
      width: min(460px, 94vw);
      max-height: none;
      border-radius: 0;
      transform: translateX(100%);
      transition: transform var(--nl-dur) var(--nl-ease-out);
      z-index: var(--nl-z-sheet);
    }
    .skills--detail .skills__aside {
      transform: none;
      box-shadow: var(--nl-shadow-3);
    }
    .skills__backdrop {
      display: block;
      position: fixed;
      inset: 0;
      border: 0;
      padding: 0;
      background: var(--nl-overlay);
      opacity: 0;
      pointer-events: none;
      transition: opacity var(--nl-dur) var(--nl-ease-out);
      z-index: calc(var(--nl-z-sheet) - 1);
    }
    .skills--detail .skills__backdrop {
      opacity: 1;
      pointer-events: auto;
    }
  }
  @media (max-width: 640px) {
    .toolbar {
      padding: var(--nl-space-3) var(--nl-space-3) var(--nl-space-2);
    }
    .pad,
    .skeleton {
      padding-inline: var(--nl-space-3);
    }
    /* A phone gets one card per skill instead of a five-column table. */
    .table {
      display: none;
    }
    .cards {
      display: grid;
    }
  }
</style>
