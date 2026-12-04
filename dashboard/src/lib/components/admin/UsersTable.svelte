<script lang="ts">
  import type { DashboardAdminUsageWindow, DashboardAdminUser } from "@nl-types";
  import {
    Button,
    Input,
    Shimmer,
    Table,
    type TableColumn,
    type TableRow,
  } from "@juspay/svelte-ui-components";
  import AppIcon from "$lib/components/common/AppIcon.svelte";
  import EmptyPanel from "$lib/components/common/EmptyPanel.svelte";
  import LoadMore from "$lib/components/common/LoadMore.svelte";
  import Notice from "$lib/components/common/Notice.svelte";
  import Panel from "$lib/components/common/Panel.svelte";
  import StatusPill from "$lib/components/common/StatusPill.svelte";
  import { describeBudgetLimit } from "$lib/utils/budget";
  import { formatCount, formatDate, formatRelative, formatUsd } from "$lib/utils/format";
  import { displayName, type AdminAction } from "./adminActions";

  /**
   * The server's users, most recently active first, a page at a time. The filter runs on the server
   * (`?q=`), so it searches everyone, not just the pages loaded. The name opens the user's page; the
   * actions open the confirm dialogs the page hosts.
   */
  type Props = {
    users: DashboardAdminUser[];
    loading: boolean;
    error: string | null;
    /** The signed-in operator, so their own row does not offer Disable. */
    selfId: string | undefined;
    query: string;
    hasMore: boolean;
    loadingMore: boolean;
    moreError: string | null;
    onsearch: (query: string) => void;
    onmore: () => void;
    onaction: (action: AdminAction) => void;
    onretry: () => void;
  };
  let {
    users,
    loading,
    error,
    selfId,
    query,
    hasMore,
    loadingMore,
    moreError,
    onsearch,
    onmore,
    onaction,
    onretry,
  }: Props = $props();

  const byId = $derived<Record<string, DashboardAdminUser>>(
    Object.fromEntries(users.map((u) => [u.id, u])),
  );

  const visible = $derived(users);

  const rows = $derived<TableRow[]>(
    visible.map((u) => ({
      id: u.id,
      name: displayName(u),
      firstSeen: u.firstSeen,
      lastActive: u.lastActive,
      apps: u.apps.length,
      today: u.usage.today.costUsd,
      last7d: u.usage.last7d.costUsd,
      last30d: u.usage.last30d.costUsd,
      budget: u.budget.dailyLimitUsd ?? -1,
      disabled: u.disabled,
    })),
  );

  const str = (v: unknown): string => (typeof v === "string" ? v : "");
  const num = (v: unknown): number => (typeof v === "number" ? v : 0);
  const userOf = (row: TableRow): DashboardAdminUser | undefined => byId[str(row.id)];
</script>

{#snippet usageWindow(w: DashboardAdminUsageWindow)}
  <span class="num two">
    <strong>{formatUsd(w.costUsd, true)}</strong>
    <span class="sub">{formatCount(w.requests)} req</span>
  </span>
{/snippet}

{#snippet userCell(row: TableRow)}
  {@const u = userOf(row)}
  {#if u}
    <span class="who">
      <a class="who__name" href="/admin/users/{encodeURIComponent(u.id)}">{displayName(u)}</a>
      <span class="sub">{u.email}</span>
      {#if u.operator}<span class="who__role">Operator</span>{/if}
    </span>
  {/if}
{/snippet}
{#snippet firstSeenCell(row: TableRow)}
  <span class="when">{formatDate(str(row.firstSeen)) || "—"}</span>
{/snippet}
{#snippet lastActiveCell(row: TableRow)}
  <span class="when" title={str(row.lastActive)}>{formatRelative(str(row.lastActive)) || "—"}</span>
{/snippet}
{#snippet methodsCell(row: TableRow)}
  {@const u = userOf(row)}
  {#if u}
    <span class="chips">
      {#each u.signInMethods as method (method)}
        <StatusPill tone="neutral" label={method === "web" ? "Web" : "App"} />
      {/each}
    </span>
  {/if}
{/snippet}
{#snippet appsCell(row: TableRow)}
  {@const u = userOf(row)}
  {#if u && u.apps.length > 0}
    <details class="apps">
      <summary>{u.apps.length} active</summary>
      <ul class="apps__list">
        {#each u.apps as grant (grant.id)}
          <li>
            <span class="apps__name">{grant.clientName}</span>
            {#if grant.deviceName}<span class="sub">{grant.deviceName}</span>{/if}
            <span class="sub">used {formatRelative(grant.lastUsedAt) || "—"}</span>
          </li>
        {/each}
      </ul>
    </details>
  {:else}
    <span class="sub">None</span>
  {/if}
{/snippet}
{#snippet todayCell(row: TableRow)}
  {@const u = userOf(row)}
  {#if u}{@render usageWindow(u.usage.today)}{/if}
{/snippet}
{#snippet weekCell(row: TableRow)}
  {@const u = userOf(row)}
  {#if u}{@render usageWindow(u.usage.last7d)}{/if}
{/snippet}
{#snippet monthCell(row: TableRow)}
  {@const u = userOf(row)}
  {#if u}{@render usageWindow(u.usage.last30d)}{/if}
{/snippet}
{#snippet budgetCell(row: TableRow)}
  {@const u = userOf(row)}
  {#if u}
    <span class="two">
      <span>{describeBudgetLimit(u.budget, u.budgetOverride)}</span>
      <span class="sub">{formatUsd(u.budget.spentUsd, true)} today</span>
    </span>
  {/if}
{/snippet}
{#snippet statusCell(row: TableRow)}
  {#if row.disabled === true}
    <StatusPill tone="err" label="Disabled" />
  {:else}
    <StatusPill tone="ok" label="Active" />
  {/if}
{/snippet}
{#snippet actionsCell(row: TableRow)}
  {@const u = userOf(row)}
  {#if u}
    <span class="actions">
      <Button
        text="Edit budget"
        variant="ghost"
        size="sm"
        onclick={() => onaction({ kind: "budget", user: u })}
      />
      <Button
        text="Revoke apps"
        variant="ghost"
        size="sm"
        disabled={u.apps.length === 0}
        title={u.apps.length === 0 ? "No app tokens to revoke" : undefined}
        onclick={() => onaction({ kind: "revoke", user: u })}
      />
      <Button
        text={u.disabled ? "Enable" : "Disable"}
        variant="ghost"
        size="sm"
        disabled={!u.disabled && u.id === selfId}
        title={!u.disabled && u.id === selfId ? "You can't disable your own account" : undefined}
        onclick={() => onaction({ kind: "status", user: u })}
      />
    </span>
  {/if}
{/snippet}

<Panel
  title="Users"
  hint={loading && users.length === 0
    ? undefined
    : `${users.length}${hasMore ? "+" : ""} ${query.trim() ? "matching" : "on this server"}`}
  flush={true}
>
  <div class="toolbar">
    <div class="search">
      <Input
        value={query}
        placeholder="Filter by name or email"
        ariaLabel="Filter users"
        maxLength={200}
        oninput={(v: string) => onsearch(v)}
      >
        {#snippet leftIcon()}<AppIcon name="search" size={16} />{/snippet}
      </Input>
    </div>
    {#if query.trim() && !loading}
      <span class="count" aria-live="polite">{visible.length}{hasMore ? "+" : ""} found</span>
    {/if}
  </div>

  {#if error}
    <div class="pad">
      <Notice tone="err" title="Couldn't load the users.">
        {error}
        {#snippet action()}
          <Button text="Retry" variant="ghost" size="sm" onclick={onretry} />
        {/snippet}
      </Notice>
    </div>
  {:else if loading && users.length === 0}
    <div class="skeleton" aria-busy="true"><Shimmer /><Shimmer /><Shimmer /><Shimmer /></div>
  {:else if rows.length === 0}
    {#if query.trim()}
      <EmptyPanel
        icon="search"
        title={`Nothing matches “${query.trim()}”`}
        body="The filter looks at names and email addresses."
      />
    {:else}
      <EmptyPanel
        icon="user"
        title="No users yet"
        body="People appear here the first time they sign in to the dashboard."
      />
    {/if}
  {:else}
    <div class="table">
      <Table
        columns={[
          {
            id: "name",
            label: "User",
            cell: userCell,
            getSortValue: (r: TableRow) => str(r.name).toLowerCase(),
          },
          {
            id: "firstSeen",
            label: "First seen",
            width: "120px",
            cell: firstSeenCell,
            getSortValue: (r: TableRow) => str(r.firstSeen),
          },
          {
            id: "lastActive",
            label: "Last active",
            width: "120px",
            cell: lastActiveCell,
            getSortValue: (r: TableRow) => str(r.lastActive),
          },
          { id: "methods", label: "Sign-in", width: "120px", cell: methodsCell, sortable: false },
          {
            id: "apps",
            label: "App tokens",
            width: "170px",
            cell: appsCell,
            getSortValue: (r: TableRow) => num(r.apps),
          },
          {
            id: "today",
            label: "Today",
            align: "right",
            width: "100px",
            cell: todayCell,
            getSortValue: (r: TableRow) => num(r.today),
          },
          {
            id: "last7d",
            label: "7 days",
            align: "right",
            width: "100px",
            cell: weekCell,
            getSortValue: (r: TableRow) => num(r.last7d),
          },
          {
            id: "last30d",
            label: "30 days",
            align: "right",
            width: "100px",
            cell: monthCell,
            getSortValue: (r: TableRow) => num(r.last30d),
          },
          {
            id: "budget",
            label: "Budget",
            width: "180px",
            cell: budgetCell,
            getSortValue: (r: TableRow) => num(r.budget),
          },
          {
            id: "disabled",
            label: "Status",
            width: "110px",
            cell: statusCell,
            getSortValue: (r: TableRow) => (r.disabled === true ? 1 : 0),
          },
          { id: "actions", label: "Actions", width: "320px", cell: actionsCell, sortable: false },
        ] satisfies TableColumn[]}
        {rows}
        sortable={true}
        sortState={{ columnId: "lastActive", direction: "desc" }}
        caption="Users of this server"
      />
    </div>
    <LoadMore
      shown={users.length}
      {hasMore}
      loading={loadingMore}
      error={moreError}
      noun="users"
      {onmore}
    />
  {/if}
</Panel>

<style>
  .toolbar {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: var(--nl-space-2) var(--nl-space-4);
    padding: 0 var(--nl-space-5) var(--nl-space-3);
    --input-width: 100%;
    --input-container-width: 100%;
    --input-margin: 0;
    --input-container-margin: 0;
  }
  .search {
    flex: 1 1 260px;
    max-width: 420px;
    min-width: 0;
  }
  .count {
    color: var(--nl-ink-3);
    font-size: var(--nl-text-xs);
    font-variant-numeric: tabular-nums;
  }
  .pad {
    padding: 0 var(--nl-space-5) var(--nl-space-5);
  }
  .table {
    overflow-x: auto;
    --table-border: 0;
    --table-border-radius: 0;
  }
  .table :global(table) {
    min-width: 1360px;
  }
  .who,
  .two {
    display: inline-grid;
    line-height: var(--nl-leading-snug);
    min-width: 0;
  }
  .who__name {
    font-weight: var(--nl-weight-medium);
  }
  .who__role {
    justify-self: start;
    margin-top: var(--nl-space-1);
    color: var(--nl-accent);
    font-size: var(--nl-text-2xs);
    font-weight: var(--nl-weight-semibold);
    letter-spacing: var(--nl-tracking-caps);
    text-transform: uppercase;
  }
  .sub {
    color: var(--nl-ink-3);
    font-size: var(--nl-text-xs);
  }
  .num {
    justify-items: end;
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
  }
  .num strong {
    font-weight: var(--nl-weight-medium);
  }
  .when {
    white-space: nowrap;
    color: var(--nl-ink-2);
  }
  .chips {
    display: inline-flex;
    flex-wrap: wrap;
    gap: var(--nl-space-1);
  }
  .apps summary {
    cursor: pointer;
    color: var(--nl-ink-2);
    white-space: nowrap;
  }
  .apps summary:hover {
    color: var(--nl-accent);
  }
  .apps__list {
    display: grid;
    gap: var(--nl-space-2);
    margin-top: var(--nl-space-2);
    padding: 0;
    list-style: none;
  }
  .apps__list li {
    display: grid;
    line-height: var(--nl-leading-snug);
  }
  .apps__name {
    font-weight: var(--nl-weight-medium);
  }
  .actions {
    display: inline-flex;
    flex-wrap: nowrap;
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
  @media (max-width: 640px) {
    .toolbar,
    .pad,
    .skeleton {
      padding-inline: var(--nl-space-3);
    }
  }
</style>
