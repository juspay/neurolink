<script lang="ts">
  import type { DashboardAdminTotals, DashboardAdminUser } from "@nl-types";
  import { onMount } from "svelte";
  import { Button } from "@juspay/svelte-ui-components";
  import AppIcon from "$lib/components/common/AppIcon.svelte";
  import Notice from "$lib/components/common/Notice.svelte";
  import PageHeader from "$lib/components/common/PageHeader.svelte";
  import AdminTotals from "$lib/components/admin/AdminTotals.svelte";
  import EventsByType from "$lib/components/admin/EventsByType.svelte";
  import OperatorsOnly from "$lib/components/admin/OperatorsOnly.svelte";
  import UserActionDialogs from "$lib/components/admin/UserActionDialogs.svelte";
  import UsersTable from "$lib/components/admin/UsersTable.svelte";
  import type { AdminAction } from "$lib/components/admin/adminActions";
  import { describeError } from "$lib/api";
  import { admin, isForbidden } from "$lib/api/admin";
  import { PagedList } from "$lib/state/paged.svelte";
  import { session } from "$lib/state/session.svelte";

  /**
   * The operator's view of the server: totals, app events by type, and every user with their activity,
   * apps, usage and budget (a page at a time). Trends, errors and quality live on /analytics. A non-operator gets the "Operators only" state; the server answers them 403.
   */
  const operator = $derived(session.user?.operator === true);
  let forbidden = $state(false);

  let totals = $state<DashboardAdminTotals | null>(null);
  let totalsLoading = $state(true);
  let totalsError = $state<string | null>(null);

  /** Users a page at a time; the search runs on the server, debounced as the operator types. */
  let query = $state("");
  const users = new PagedList<DashboardAdminUser>((cursor) =>
    admin.users({ cursor, q: query.trim() || undefined }),
  );
  let searchTimer: ReturnType<typeof setTimeout> | undefined;
  function search(next: string): void {
    query = next;
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => void loadUsers(), 250);
  }

  let pendingAction = $state<AdminAction | null>(null);
  let notice = $state<string | null>(null);

  async function loadTotals(): Promise<void> {
    totalsLoading = true;
    totalsError = null;
    try {
      totals = await admin.totals();
    } catch (e) {
      if (isForbidden(e)) forbidden = true;
      else totalsError = describeError(e);
    } finally {
      totalsLoading = false;
    }
  }

  async function loadUsers(): Promise<void> {
    await users.reload();
  }

  function reload(): void {
    void loadTotals();
    void loadUsers();
  }

  async function done(message: string): Promise<void> {
    pendingAction = null;
    notice = message;
    await Promise.all([loadUsers(), loadTotals(), session.refresh()]);
  }

  onMount(() => {
    if (!operator) {
      forbidden = true;
      return;
    }
    reload();
  });
</script>

<svelte:head>
  <title>Admin · NeuroLink Dashboard</title>
</svelte:head>

<div class="nl-page">
  <PageHeader
    title="Admin"
    lead="Everyone who uses this server: when they were last active, the apps they signed in to, what they spent, and their daily budget."
  >
    {#snippet actions()}
      {#if !forbidden}
        <Button
          text="Refresh"
          variant="secondary"
          size="sm"
          disabled={totalsLoading || users.loading}
          onclick={reload}
        >
          {#snippet icon()}<AppIcon name="refresh" size={14} />{/snippet}
        </Button>
      {/if}
    {/snippet}
  </PageHeader>

  {#if forbidden}
    <OperatorsOnly />
  {:else}
    {#if notice}
      <Notice tone="ok">
        {notice}
        {#snippet action()}
          <Button text="Dismiss" variant="ghost" size="sm" onclick={() => (notice = null)} />
        {/snippet}
      </Notice>
    {/if}

    {#if totalsError}
      <Notice tone="err" title="Couldn't load the totals.">
        {totalsError}
        {#snippet action()}
          <Button text="Retry" variant="ghost" size="sm" onclick={() => void loadTotals()} />
        {/snippet}
      </Notice>
    {/if}

    <AdminTotals {totals} loading={totalsLoading} />

    <div class="grid">
      <UsersTable
        users={users.items}
        loading={users.loading}
        error={users.error}
        selfId={session.user?.id}
        {query}
        hasMore={users.hasMore}
        loadingMore={users.loadingMore}
        moreError={users.moreError}
        onsearch={search}
        onmore={() => void users.more()}
        onaction={(next) => (pendingAction = next)}
        onretry={() => void loadUsers()}
      />
      <EventsByType {totals} loading={totalsLoading} />
    </div>
  {/if}

  <UserActionDialogs action={pendingAction} onclose={() => (pendingAction = null)} ondone={done} />
</div>

<style>
  /* The users table needs the full width for its columns; the events list sits below it. */
  .grid {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: var(--nl-space-4);
  }
</style>
