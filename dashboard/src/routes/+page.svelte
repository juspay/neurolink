<script lang="ts">
  import type { DashboardAgent, DashboardUsageSummary } from "@nl-types";
  import { onMount } from "svelte";
  import Notice from "$lib/components/common/Notice.svelte";
  import PageHeader from "$lib/components/common/PageHeader.svelte";
  import OperatorToday from "$lib/components/home/OperatorToday.svelte";
  import ProvidersPanel from "$lib/components/home/ProvidersPanel.svelte";
  import RecentSessions from "$lib/components/home/RecentSessions.svelte";
  import SavedAgents from "$lib/components/home/SavedAgents.svelte";
  import TodayPanel from "$lib/components/home/TodayPanel.svelte";
  import TryIt from "$lib/components/home/TryIt.svelte";
  import {
    agents as agentsApi,
    describeError,
    memory as memoryApi,
    usage as usageApi,
    type MemorySession,
  } from "$lib/api";
  import { catalog } from "$lib/state/catalog.svelte";
  import { session } from "$lib/state/session.svelte";

  let usage = $state<DashboardUsageSummary | null>(null);
  let usageLoading = $state(true);

  let sessions = $state<MemorySession[]>([]);
  let sessionsLoading = $state(true);
  let sessionsError = $state<string | null>(null);

  let agents = $state<DashboardAgent[]>([]);
  let agentsLoading = $state(true);
  let agentsError = $state<string | null>(null);

  const firstName = $derived(session.user?.name.split(" ")[0] ?? "");
  const notice = $derived(catalog.data?.defaultsNotice ?? []);

  onMount(() => {
    usageApi
      .summary(1)
      .then((u) => (usage = u))
      .catch(() => (usage = null))
      .finally(() => (usageLoading = false));

    memoryApi
      .sessions()
      .then((r) => (sessions = Array.isArray(r) ? r : r.sessions))
      .catch((e) => (sessionsError = describeError(e)))
      .finally(() => (sessionsLoading = false));

    agentsApi
      .list({ limit: 5 })
      .then((page) => (agents = page.items))
      .catch((e) => (agentsError = describeError(e)))
      .finally(() => (agentsLoading = false));
  });
</script>

<svelte:head>
  <title>Home · NeuroLink Dashboard</title>
</svelte:head>

<div class="nl-page">
  <PageHeader
    title={firstName ? `Hello, ${firstName}` : "Home"}
    lead="What is running, what it cost today, and where to start."
  />

  {#if notice.length}
    <Notice tone="warn" title="Running with defaults.">
      {notice.join(" ")}
      {#snippet action()}<a href="/settings#keys">Add keys in Settings →</a>{/snippet}
    </Notice>
  {/if}

  {#if session.user?.operator}
    <OperatorToday />
  {/if}

  <div class="row row--top">
    <ProvidersPanel />
    <TodayPanel {usage} loading={usageLoading} />
  </div>

  <TryIt />

  <div class="row row--bottom">
    <RecentSessions {sessions} loading={sessionsLoading} error={sessionsError} />
    <SavedAgents {agents} loading={agentsLoading} error={agentsError} />
  </div>
</div>

<style>
  .row {
    display: grid;
    gap: var(--nl-space-4);
    align-items: start;
  }
  .row--top,
  .row--bottom {
    grid-template-columns: minmax(0, 1fr) minmax(300px, 380px);
  }
  @media (max-width: 1100px) {
    .row--top,
    .row--bottom {
      grid-template-columns: minmax(0, 1fr);
    }
  }
</style>
