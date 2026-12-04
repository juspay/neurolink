<script lang="ts">
  import { onMount } from "svelte";
  import { goto } from "$app/navigation";
  import LoadMore from "$lib/components/common/LoadMore.svelte";
  import Notice from "$lib/components/common/Notice.svelte";
  import PageHeader from "$lib/components/common/PageHeader.svelte";
  import RawJson from "$lib/components/common/RawJson.svelte";
  import ShowAsCode from "$lib/components/common/ShowAsCode.svelte";
  import MemoryStats from "$lib/components/memory/MemoryStats.svelte";
  import SessionsTable from "$lib/components/memory/SessionsTable.svelte";
  import { ApiError, describeError } from "$lib/api";
  import {
    memory as memoryApi,
    normaliseSessions,
    type MemoryHealth,
    type MemorySessionSummary,
    type MemoryStatsResponse,
  } from "$lib/api/memory";
  import { preferences } from "$lib/state/preferences.svelte";

  let sessions = $state<MemorySessionSummary[]>([]);
  let sessionsLoading = $state(true);
  let sessionsError = $state<string | null>(null);
  let listNote = $state<string | null>(null);
  let memoryOff = $state<string | null>(null);
  /** The server pages the list (`nextCursor`); "Load more" appends the next page. */
  let nextCursor = $state<string | undefined>(undefined);
  let loadingMore = $state(false);
  let moreError = $state<string | null>(null);

  let stats = $state<MemoryStatsResponse | null>(null);
  let statsLoading = $state(true);
  let statsForbidden = $state(false);
  let statsError = $state<string | null>(null);

  let health = $state<MemoryHealth | null>(null);

  async function loadSessions(): Promise<void> {
    sessionsLoading = true;
    sessionsError = null;
    memoryOff = null;
    try {
      const page = normaliseSessions(await memoryApi.sessions());
      sessions = page.sessions;
      nextCursor = page.nextCursor;
      moreError = null;
      listNote = page.message ?? null;
    } catch (e) {
      if (e instanceof ApiError && e.code === "MEMORY_UNAVAILABLE") {
        memoryOff = e.message;
        sessions = [];
      } else {
        sessionsError = describeError(e);
      }
    } finally {
      sessionsLoading = false;
    }
  }

  async function loadMore(): Promise<void> {
    if (!nextCursor || loadingMore) return;
    loadingMore = true;
    moreError = null;
    try {
      const page = normaliseSessions(await memoryApi.sessions({ cursor: nextCursor }));
      sessions = [...sessions, ...page.sessions];
      nextCursor = page.nextCursor;
    } catch (e) {
      moreError = describeError(e);
    } finally {
      loadingMore = false;
    }
  }

  async function loadStats(): Promise<void> {
    statsLoading = true;
    statsForbidden = false;
    statsError = null;
    try {
      stats = await memoryApi.stats();
    } catch (e) {
      stats = null;
      if (e instanceof ApiError && (e.status === 403 || e.code === "FORBIDDEN")) {
        statsForbidden = true;
      } else if (!(e instanceof ApiError && e.code === "MEMORY_UNAVAILABLE")) {
        statsError = describeError(e);
      }
    } finally {
      statsLoading = false;
    }
  }

  async function loadHealth(): Promise<void> {
    try {
      health = await memoryApi.health();
    } catch {
      health = null;
    }
  }

  onMount(() => {
    void loadSessions();
    void loadStats();
    void loadHealth();
  });

  const ownMessages = $derived(
    sessions.reduce((n, s) => n + (s.messageCount ?? s.messages?.length ?? 0), 0),
  );

  const sdkCode = `import { NeuroLink } from "@juspay/neurolink";\n\nconst neurolink = new NeuroLink();\nconst sessions = await neurolink.listSessions();\nfor (const s of sessions) {\n  const history = await neurolink.getConversationHistory(s.sessionId);\n  process.stdout.write(\`\${s.sessionId}: \${history.length} messages\\n\`);\n}`;
</script>

<svelte:head>
  <title>Memory · NeuroLink Dashboard</title>
</svelte:head>

<div class="nl-page">
  <PageHeader
    title="Memory"
    lead="Every conversation this server kept for you. Open one to read the transcript, export it as JSON, or clear it."
  >
    {#snippet actions()}
      <ShowAsCode sdk={sdkCode} />
    {/snippet}
  </PageHeader>

  {#if memoryOff}
    <Notice tone="warn" title="Conversation memory is off on this server.">
      {memoryOff} Chat still works; nothing is kept between requests until the operator turns memory on.
    </Notice>
  {/if}

  <MemoryStats
    {stats}
    loading={statsLoading && sessionsLoading}
    ownSessions={sessions.length}
    {ownMessages}
    storeType={health?.type}
  />

  {#if statsForbidden}
    <Notice tone="info" title="Server-wide statistics need an admin role.">
      The tiles above count your own sessions instead. An operator sees totals across every user.
    </Notice>
  {:else if statsError}
    <Notice tone="warn" title="Couldn't read memory statistics."
      >{statsError} The tiles count your own sessions instead.</Notice
    >
  {/if}

  <SessionsTable
    {sessions}
    loading={sessionsLoading}
    error={sessionsError}
    note={listNote}
    onopen={(id) => void goto(`/memory/${encodeURIComponent(id)}`)}
    onretry={() => void loadSessions()}
  />
  <LoadMore
    shown={sessions.length}
    hasMore={nextCursor !== undefined}
    loading={loadingMore}
    error={moreError}
    noun="sessions"
    onmore={() => void loadMore()}
  />

  {#if preferences.developerMode}
    <div class="raw">
      <RawJson label="GET /api/memory/sessions" value={sessions} />
      {#if stats}<RawJson label="GET /api/memory/stats" value={stats} />{/if}
    </div>
  {/if}
</div>

<style>
  .raw {
    display: grid;
    gap: var(--nl-space-4);
  }
</style>
