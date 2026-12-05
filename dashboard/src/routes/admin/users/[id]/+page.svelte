<script lang="ts">
  import type {
    DashboardAdminUserDetail,
    DashboardAnalyticsRange,
    DashboardAnalyticsUserActivity,
  } from "@nl-types";
  import { untrack } from "svelte";
  import { page } from "$app/state";
  import { Button, KeyValue, Shimmer, StatCard } from "@juspay/svelte-ui-components";
  import AppIcon from "$lib/components/common/AppIcon.svelte";
  import EmptyPanel from "$lib/components/common/EmptyPanel.svelte";
  import Notice from "$lib/components/common/Notice.svelte";
  import PageHeader from "$lib/components/common/PageHeader.svelte";
  import Panel from "$lib/components/common/Panel.svelte";
  import StatusPill from "$lib/components/common/StatusPill.svelte";
  import OperatorsOnly from "$lib/components/admin/OperatorsOnly.svelte";
  import UserActionDialogs from "$lib/components/admin/UserActionDialogs.svelte";
  import SourceLinks from "$lib/components/common/SourceLinks.svelte";
  import ActivityCards from "$lib/components/analytics/ActivityCards.svelte";
  import RangeSwitch from "$lib/components/analytics/RangeSwitch.svelte";
  import { displayName, type AdminAction } from "$lib/components/admin/adminActions";
  import ProviderTable from "$lib/components/usage/ProviderTable.svelte";
  import { seriesIndexByProvider } from "$lib/components/usage/series";
  import { ApiError, describeError } from "$lib/api";
  import { admin, isForbidden } from "$lib/api/admin";
  import { analytics } from "$lib/api/analytics";
  import { session } from "$lib/state/session.svelte";
  import { describeBudgetLimit } from "$lib/utils/budget";
  import { formatCount, formatDate, formatRelative, formatUsd } from "$lib/utils/format";

  /**
   * One user, as an operator sees them: usage, budget, apps, and their activity aggregated from the
   * telemetry store (requests, dictations, latency, errors). Their raw log lines, events and traces are
   * one click away in OpenObserve and Langfuse, never listed here.
   */
  const id = $derived(page.params.id ?? "");
  const operator = $derived(session.user?.operator === true);

  let user = $state<DashboardAdminUserDetail | null>(null);
  let loading = $state(true);
  let error = $state<string | null>(null);
  let notFound = $state(false);
  let forbidden = $state(false);

  let activityRange = $state<DashboardAnalyticsRange>("7d");
  let activity = $state<DashboardAnalyticsUserActivity | null>(null);
  let activityLoading = $state(false);
  let activityError = $state<string | null>(null);
  let activityRequest = 0;
  async function loadActivity(userId: string, range: DashboardAnalyticsRange): Promise<void> {
    const n = ++activityRequest;
    activityLoading = true;
    activityError = null;
    try {
      const next = await analytics.user(userId, range);
      if (n === activityRequest) activity = next;
    } catch (e) {
      if (n === activityRequest) {
        activity = null;
        activityError = describeError(e);
      }
    } finally {
      if (n === activityRequest) activityLoading = false;
    }
  }
  function setActivityRange(range: DashboardAnalyticsRange): void {
    activityRange = range;
    void loadActivity(id, range);
  }

  let pendingAction = $state<AdminAction | null>(null);
  let notice = $state<string | null>(null);

  async function load(userId: string): Promise<void> {
    loading = true;
    error = null;
    notFound = false;
    try {
      user = await admin.user(userId);
    } catch (e) {
      user = null;
      if (isForbidden(e)) forbidden = true;
      else if (e instanceof ApiError && (e.status === 404 || e.code === "DASHBOARD_NOT_FOUND"))
        notFound = true;
      else error = describeError(e);
    } finally {
      loading = false;
    }
  }

  // Reload when the route's id changes; the load itself must not become a dependency.
  $effect(() => {
    const current = id;
    const allowed = operator;
    untrack(() => {
      if (!allowed) {
        forbidden = true;
        loading = false;
        return;
      }
      void load(current);
      void loadActivity(current, activityRange);
    });
  });

  async function done(message: string): Promise<void> {
    pendingAction = null;
    notice = message;
    await Promise.all([load(id), session.refresh()]);
  }

  const own = $derived(user !== null && user.id === session.user?.id);
  const title = $derived(user ? displayName(user) : loading ? "User" : `User ${id}`);
  const seriesOf = $derived(
    seriesIndexByProvider(
      [...(user?.usageByProvider ?? [])]
        .sort((a, b) => b.costUsd - a.costUsd)
        .map((r) => r.provider),
    ),
  );

  const windows = $derived(
    user
      ? [
          { title: "Today", w: user.usage.today },
          { title: "Last 7 days", w: user.usage.last7d },
          { title: "Last 30 days", w: user.usage.last30d },
        ]
      : [],
  );

  const facts = $derived(
    user
      ? [
          { label: "Email", value: user.email },
          { label: "User id", value: user.id },
          { label: "First seen", value: formatDate(user.firstSeen) || null },
          { label: "Last active", value: formatRelative(user.lastActive) || null },
          {
            label: "Sign-in",
            value: user.signInMethods.map((m) => (m === "web" ? "Web" : "App")).join(", "),
          },
          { label: "Role", value: user.operator ? "Operator" : "Member" },
          { label: "Budget", value: describeBudgetLimit(user.budget, user.budgetOverride) },
          { label: "Spent today", value: formatUsd(user.budget.spentUsd, true) },
        ]
      : [],
  );
</script>

<svelte:head>
  <title>{title} · Admin · NeuroLink Dashboard</title>
</svelte:head>

<div class="nl-page">
  <a class="back" href="/admin"><AppIcon name="chevronsLeft" size={14} /> All users</a>

  {#if forbidden}
    <PageHeader title="Admin" />
    <OperatorsOnly />
  {:else}
    <PageHeader
      {title}
      lead={user ? `${user.email}${user.operator ? " · operator" : ""}` : undefined}
    >
      {#snippet actions()}
        {#if user}
          {@const u = user}
          {#if u.disabled}<StatusPill tone="err" label="Disabled" />{/if}
          <Button
            text="Edit budget"
            variant="secondary"
            size="sm"
            onclick={() => (pendingAction = { kind: "budget", user: u })}
          />
          <Button
            text="Revoke app tokens"
            variant="secondary"
            size="sm"
            disabled={u.apps.length === 0}
            onclick={() => (pendingAction = { kind: "revoke", user: u })}
          />
          <Button
            text={u.disabled ? "Enable" : "Disable"}
            variant="secondary"
            size="sm"
            disabled={!u.disabled && own}
            title={!u.disabled && own ? "You can't disable your own account" : undefined}
            onclick={() => (pendingAction = { kind: "status", user: u })}
          />
        {/if}
      {/snippet}
    </PageHeader>

    {#if notice}
      <Notice tone="ok">
        {notice}
        {#snippet action()}
          <Button text="Dismiss" variant="ghost" size="sm" onclick={() => (notice = null)} />
        {/snippet}
      </Notice>
    {/if}

    {#if error}
      <Panel>
        <Notice tone="err" title="Couldn't load this user.">
          {error}
          {#snippet action()}
            <Button text="Retry" variant="ghost" size="sm" onclick={() => void load(id)} />
          {/snippet}
        </Notice>
      </Panel>
    {:else if notFound}
      <Panel>
        <EmptyPanel
          icon="user"
          title="No such user"
          body="Nobody with this id has signed in to this server."
        >
          {#snippet action()}
            <Button text="Back to Admin" variant="secondary" size="sm" href="/admin" />
          {/snippet}
        </EmptyPanel>
      </Panel>
    {:else if loading && !user}
      <div class="skeleton" aria-busy="true"><Shimmer /><Shimmer /><Shimmer /></div>
    {:else if user}
      {@const u = user}
      <div class="stats">
        {#each windows as tile (tile.title)}
          <StatCard
            title={tile.title}
            value={formatUsd(tile.w.costUsd, true)}
            subtitle={`${formatCount(tile.w.requests)} request${tile.w.requests === 1 ? "" : "s"}`}
          />
        {/each}
        <StatCard
          title="Budget"
          value={describeBudgetLimit(u.budget, u.budgetOverride)}
          subtitle={`${formatUsd(u.budget.spentUsd, true)} spent today`}
        />
      </div>

      <div class="grid">
        <div class="main">
          <ProviderTable
            rows={u.usageByProvider}
            {seriesOf}
            loading={false}
            rangeLabel="last 30 days"
          />
          <Panel title="Activity" hint="aggregated from the telemetry store">
            {#snippet actions()}
              <RangeSwitch value={activityRange} onchange={setActivityRange} />
            {/snippet}
            {#if activityError}
              <Notice tone="err" title="Couldn't load this person's activity.">
                {activityError}
                {#snippet action()}
                  <Button
                    text="Retry"
                    variant="ghost"
                    size="sm"
                    onclick={() => void loadActivity(u.id, activityRange)}
                  />
                {/snippet}
              </Notice>
            {/if}
            <ActivityCards {activity} loading={activityLoading} full={true} />
          </Panel>
          {#if activity && activity.links.length > 0}
            <Panel title="Raw records" hint="opens in a new tab">
              <p class="raw-lead">
                Their request log, app events, app logs and traces are in OpenObserve; their
                evaluated dictations are in Langfuse.
              </p>
              <SourceLinks links={activity.links} />
            </Panel>
          {/if}
        </div>

        <div class="side">
          <Panel title="About">
            <KeyValue items={facts} columns={1} size="sm" />
          </Panel>

          <Panel title="Signed-in apps" hint={`${u.apps.length} active`} flush={true}>
            {#if u.apps.length === 0}
              <EmptyPanel
                icon="key"
                title="No apps"
                body="Apps this person signs in to with NeuroLink appear here."
              />
            {:else}
              <ul class="apps">
                {#each u.apps as grant (grant.id)}
                  <li class="apps__item">
                    <span class="apps__who">
                      <span class="apps__name">{grant.clientName}</span>
                      {#if grant.deviceName}<span class="sub">{grant.deviceName}</span>{/if}
                      <span class="sub"
                        >used {formatRelative(grant.lastUsedAt) || "—"} · signed in {formatDate(
                          grant.createdAt,
                        ) || "—"}</span
                      >
                    </span>
                    <Button
                      text="Revoke"
                      variant="ghost"
                      size="sm"
                      onclick={() => (pendingAction = { kind: "revoke", user: u, grant })}
                    />
                  </li>
                {/each}
              </ul>
            {/if}
          </Panel>
        </div>
      </div>
    {/if}
  {/if}

  <UserActionDialogs action={pendingAction} onclose={() => (pendingAction = null)} ondone={done} />
</div>

<style>
  .back {
    display: inline-flex;
    align-items: center;
    gap: var(--nl-space-1);
    justify-self: start;
    margin-bottom: calc(-1 * var(--nl-space-3));
    color: var(--nl-ink-2);
    font-size: var(--nl-text-sm);
  }
  .back:hover {
    color: var(--nl-accent);
  }
  .stats {
    display: grid;
    grid-template-columns: repeat(4, minmax(0, 1fr));
    gap: var(--nl-space-4);
    --statcard-value-font-size: var(--nl-text-2xl);
    --statcard-value-font-weight: var(--nl-weight-semibold);
    --statcard-padding: var(--nl-space-4) var(--nl-space-5);
  }
  .grid {
    display: grid;
    grid-template-columns: minmax(0, 1fr) minmax(260px, 340px);
    gap: var(--nl-space-4);
    align-items: start;
  }
  .main,
  .side {
    display: grid;
    gap: var(--nl-space-4);
    min-width: 0;
  }
  .side {
    --keyvalue-value-size: var(--nl-text-sm);
  }
  .raw-lead {
    margin-bottom: var(--nl-space-3);
    color: var(--nl-ink-2);
    font-size: var(--nl-text-sm);
  }
  .apps {
    list-style: none;
    padding: 0 0 var(--nl-space-2);
  }
  .apps__item {
    display: flex;
    align-items: center;
    gap: var(--nl-space-2);
    padding: var(--nl-space-2) var(--nl-space-3) var(--nl-space-2) var(--nl-space-5);
  }
  .apps__item + .apps__item {
    border-top: 1px solid var(--nl-line);
  }
  .apps__who {
    display: grid;
    flex: 1;
    min-width: 0;
    line-height: var(--nl-leading-snug);
  }
  .apps__name {
    font-weight: var(--nl-weight-medium);
  }
  .sub {
    color: var(--nl-ink-3);
    font-size: var(--nl-text-xs);
    overflow-wrap: anywhere;
  }
  .skeleton {
    display: grid;
    gap: var(--nl-space-4);
    --shimmer-height: 88px;
    --shimmer-width: 100%;
    --shimmer-border-radius: var(--nl-radius-lg);
    --shimmer-background: var(--nl-surface-2);
    --shimmer-highlight: var(--nl-surface-3);
    --shimmer-duration: var(--nl-dur-ambient);
  }
  @media (max-width: 1100px) {
    .grid {
      grid-template-columns: minmax(0, 1fr);
    }
    .stats {
      grid-template-columns: repeat(2, minmax(0, 1fr));
    }
  }
  @media (max-width: 480px) {
    .stats {
      grid-template-columns: minmax(0, 1fr);
    }
  }
</style>
