<script lang="ts">
  import type {
    DashboardServerSetting,
    DashboardServerSettingAuditEntry,
    DashboardServerSettingInput,
    DashboardServerSettings,
    DashboardServerStatus,
  } from "@nl-types";
  import { onDestroy, onMount } from "svelte";
  import { Button, Modal } from "@juspay/svelte-ui-components";
  import AppIcon from "$lib/components/common/AppIcon.svelte";
  import Notice from "$lib/components/common/Notice.svelte";
  import PageHeader from "$lib/components/common/PageHeader.svelte";
  import StatusPill from "$lib/components/common/StatusPill.svelte";
  import OperatorsOnly from "$lib/components/admin/OperatorsOnly.svelte";
  import ActivityList from "$lib/components/server/ActivityList.svelte";
  import CorrectionSection from "$lib/components/server/CorrectionSection.svelte";
  import EnginesSection from "$lib/components/server/EnginesSection.svelte";
  import SettingsGroup from "$lib/components/server/SettingsGroup.svelte";
  import { describeError } from "$lib/api";
  import { isForbidden } from "$lib/api/admin";
  import { serverSettings } from "$lib/api/serverSettings";
  import { PagedList } from "$lib/state/paged.svelte";
  import { session } from "$lib/state/session.svelte";
  import { formatRelative } from "$lib/utils/format";

  /**
   * The operators' control panel for what the live STT and voice server runs for everyone: the
   * correction writer, the engines, the decision provider, eval collection and rate limits, and the
   * default daily budget. A Live change applies to the next call; a Restart change is saved and applies
   * once the server restarts (the page offers the restart when the server runs under systemd). A person
   * who is not an operator sees "Operators only" and nothing is fetched; the server answers them 403.
   */
  const operator = $derived(session.user?.operator === true);
  let forbidden = $state(false);

  let data = $state<DashboardServerSettings | null>(null);
  let loading = $state(true);
  let loadError = $state<string | null>(null);
  let busy = $state(false);
  let notice = $state<{ tone: "ok" | "err"; title: string; text: string } | null>(null);

  let status = $state<DashboardServerStatus | null>(null);
  let statusLoading = $state(false);
  let statusError = $state<string | null>(null);

  const activity = new PagedList<DashboardServerSettingAuditEntry>((cursor) =>
    serverSettings.audit({ cursor, limit: 20 }),
  );

  let confirmRestart = $state(false);
  let restarting = $state(false);
  let restartError = $state<string | null>(null);
  let pollTimer: ReturnType<typeof setTimeout> | undefined;

  const settings = $derived(data?.settings ?? []);
  const inGroup = (group: DashboardServerSetting["group"]): DashboardServerSetting[] =>
    settings.filter((s) => s.group === group);
  const pendingCount = $derived(settings.filter((s) => s.restartRequired).length);
  const sentence = (text: string | undefined): string =>
    text ? `${text.charAt(0).toUpperCase()}${text.slice(1)}.` : "";
  const labelOf = (key: string): string => settings.find((s) => s.key === key)?.label ?? key;

  async function load(): Promise<void> {
    loading = true;
    loadError = null;
    try {
      data = await serverSettings.list();
    } catch (e) {
      if (isForbidden(e)) forbidden = true;
      else loadError = describeError(e);
    } finally {
      loading = false;
    }
  }

  async function loadStatus(): Promise<void> {
    statusLoading = true;
    statusError = null;
    try {
      status = await serverSettings.status();
    } catch (e) {
      statusError = describeError(e);
    } finally {
      statusLoading = false;
    }
  }

  function refreshAll(): void {
    void load();
    void loadStatus();
    void activity.reload();
  }

  async function apply(key: string, input: DashboardServerSettingInput): Promise<boolean> {
    busy = true;
    notice = null;
    try {
      data = await serverSettings.set(key, input);
      const changed = data.settings.find((s) => s.key === key);
      notice = {
        tone: "ok",
        title: `${labelOf(key)} saved.`,
        text:
          changed?.class === "restart"
            ? "It applies after the server restarts."
            : "The next call on this server uses it.",
      };
      void activity.reload();
      void loadStatus();
      return true;
    } catch (e) {
      notice = { tone: "err", title: `${labelOf(key)} was not changed.`, text: describeError(e) };
      return false;
    } finally {
      busy = false;
    }
  }

  async function reset(...keys: string[]): Promise<void> {
    busy = true;
    notice = null;
    try {
      for (const key of keys) {
        const current = data?.settings.find((s) => s.key === key);
        if (keys.length > 1 && current?.source !== "override" && current?.pending === undefined)
          continue;
        data = await serverSettings.reset(key);
      }
      notice = {
        tone: "ok",
        title: `${labelOf(keys[0] ?? "")} is back to the server default.`,
        text: "The value the server started with applies again.",
      };
      void activity.reload();
      void loadStatus();
    } catch (e) {
      notice = { tone: "err", title: "Not reset.", text: describeError(e) };
    } finally {
      busy = false;
    }
  }

  /** After a restart: poll until the server answers with a new start time. */
  function waitForServer(previousStart: string | undefined, deadline: number): void {
    pollTimer = setTimeout(async () => {
      try {
        const next = await serverSettings.list();
        if (next.startedAt !== previousStart) {
          data = next;
          restarting = false;
          notice = {
            tone: "ok",
            title: "The server is back.",
            text: `It restarted ${formatRelative(next.startedAt)} with the saved settings.`,
          };
          void loadStatus();
          void activity.reload();
          return;
        }
      } catch {
        // Down while it restarts.
      }
      if (Date.now() > deadline) {
        restarting = false;
        notice = {
          tone: "err",
          title: "The server has not come back yet.",
          text: "It was asked to restart more than a minute ago. Check the service on the host.",
        };
        return;
      }
      waitForServer(previousStart, deadline);
    }, 2000);
  }

  async function restart(): Promise<void> {
    restartError = null;
    restarting = true;
    const previousStart = data?.startedAt;
    try {
      const result = await serverSettings.restart();
      confirmRestart = false;
      notice = {
        tone: "ok",
        title: "Restarting…",
        text: `${result.message} This page reconnects on its own.`,
      };
      waitForServer(previousStart, Date.now() + 75_000);
    } catch (e) {
      restarting = false;
      restartError = describeError(e);
    }
  }

  onMount(() => {
    if (!operator) {
      forbidden = true;
      loading = false;
      return;
    }
    refreshAll();
  });
  onDestroy(() => clearTimeout(pollTimer));
</script>

<svelte:head>
  <title>Voice server · NeuroLink Dashboard</title>
</svelte:head>

<div class="nl-page">
  <PageHeader
    title="Voice server"
    lead="What the live STT and voice server runs for everyone. Live changes apply to the next call; restart changes wait for a restart."
  >
    {#snippet actions()}
      {#if !forbidden}
        <Button
          text="Refresh"
          variant="secondary"
          size="sm"
          disabled={loading || busy}
          onclick={refreshAll}
        >
          {#snippet icon()}<AppIcon name="refresh" size={14} />{/snippet}
        </Button>
      {/if}
    {/snippet}
  </PageHeader>

  {#if forbidden}
    <OperatorsOnly
      body="This page controls the STT and voice settings the server runs for every user. It is open to the people the server lists as operators."
    />
  {:else}
    {#if notice}
      <Notice tone={notice.tone} title={notice.title}>
        {notice.text}
        {#snippet action()}
          <Button text="Dismiss" variant="ghost" size="sm" onclick={() => (notice = null)} />
        {/snippet}
      </Notice>
    {/if}

    {#if loadError}
      <Notice tone="err" title="Couldn't load the server settings.">
        {loadError}
        {#snippet action()}
          <Button text="Retry" variant="ghost" size="sm" onclick={() => void load()} />
        {/snippet}
      </Notice>
    {/if}

    {#if data && (pendingCount > 0 || restarting)}
      <div class="restart" role="status">
        <div class="restart__text">
          <StatusPill tone="warn" label="Restart required" />
          <span>
            {#if restarting}
              Restarting; the page reconnects when the server answers again (about 10–20 s).
            {:else}
              {pendingCount} saved {pendingCount === 1 ? "change applies" : "changes apply"} only after
              the server restarts.
              {#if !data.restart.supported}{sentence(data.restart.reason)}{/if}
            {/if}
          </span>
        </div>
        <Button
          text="Restart server…"
          variant="primary"
          size="sm"
          loading={restarting}
          disabled={restarting || !data.restart.supported}
          onclick={() => (confirmRestart = true)}
        />
      </div>
    {/if}

    {#if loading && !data}
      <StatusPill tone="live" pulse={true} label="Loading the server settings…" />
    {:else if data}
      <div class="layout">
        <div class="main">
          <CorrectionSection
            settings={inGroup("correction")}
            {busy}
            onapply={apply}
            onreset={(...keys) => void reset(...keys)}
            lastCallMs={status?.writer.lastCall?.latencyMs}
          />
          <EnginesSection
            settings={inGroup("engines")}
            {status}
            {statusLoading}
            {statusError}
            {busy}
            onsave={(key, value) => void apply(key, { value })}
            onreset={(key) => void reset(key)}
            onrecheck={() => void loadStatus()}
          />
          <SettingsGroup
            title="Decisions"
            hint="the model the correction guard asks per dictionary term"
            settings={inGroup("decisions")}
            {busy}
            onsave={(key, value) => void apply(key, { value })}
            onreset={(key) => void reset(key)}
          >
            {#snippet intro()}
              <div class="decision">
                {#if status?.decision.provider}
                  <StatusPill tone="ok" label="In use" detail={status.decision.provider} />
                  <span class="decision__model"
                    >{status.decision.model ?? "provider default model"}</span
                  >
                {:else if status}
                  <StatusPill tone="neutral" label="None configured" />
                  <span class="decision__model">Dictionary terms are applied as is.</span>
                {:else}
                  <StatusPill tone="live" pulse={true} label="Checking…" />
                {/if}
                {#if status && status.decision.configured.length > 1}
                  <span class="decision__also">
                    Also configured, in precedence order: {status.decision.configured
                      .slice(1)
                      .join(", ")}.
                  </span>
                {/if}
                <p class="decision__note">
                  The first configured decision provider is used; which one is a matter of which
                  keys the server's environment holds, so it is read-only here.
                </p>
              </div>
            {/snippet}
          </SettingsGroup>
          <SettingsGroup
            title="Evals & telemetry"
            hint="what the server collects, and how fast apps may send it"
            settings={inGroup("evals")}
            {busy}
            onsave={(key, value) => void apply(key, { value })}
            onreset={(key) => void reset(key)}
          />
          <SettingsGroup
            title="Budget"
            hint="house-key spend per person per UTC day"
            settings={inGroup("budget")}
            {busy}
            onsave={(key, value) => void apply(key, { value })}
            onreset={(key) => void reset(key)}
          />
        </div>
        <aside class="side">
          <ActivityList
            items={activity.items}
            loading={activity.loading}
            error={activity.error}
            hasMore={activity.hasMore}
            loadingMore={activity.loadingMore}
            moreError={activity.moreError}
            {labelOf}
            onmore={() => void activity.more()}
          />
        </aside>
      </div>
    {/if}
  {/if}

  {#if confirmRestart && data}
    <Modal
      header={{ text: "Restart the voice server?" }}
      role="alertdialog"
      ariaLabel="Restart the voice server?"
      ondismiss={() => !restarting && (confirmRestart = false)}
      onoverlayclick={() => !restarting && (confirmRestart = false)}
    >
      {#snippet content()}
        <div class="dialog">
          <p>
            Every live caption, dictation and dashboard session on this server drops for about
            <strong>10–20 seconds</strong> while systemd starts it again. When it is back it runs with:
          </p>
          <ul>
            {#each settings.filter((s) => s.restartRequired) as s (s.key)}
              <li>
                <strong>{s.label}</strong> →
                <code>{s.pending === null ? "(hidden)" : s.pending || "unset"}</code>
              </li>
            {/each}
          </ul>
          {#if restartError}<Notice tone="err" title="Not restarted.">{restartError}</Notice>{/if}
        </div>
      {/snippet}
      {#snippet footerSnippet()}
        <div class="dialog__actions">
          <Button
            text="Cancel"
            variant="secondary"
            disabled={restarting}
            onclick={() => (confirmRestart = false)}
          />
          <Button
            text="Restart now"
            variant="destructive"
            loading={restarting}
            disabled={restarting}
            onclick={() => void restart()}
          />
        </div>
      {/snippet}
    </Modal>
  {/if}
</div>

<style>
  .layout {
    display: grid;
    grid-template-columns: minmax(0, 1fr) minmax(280px, 360px);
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
    position: sticky;
    top: calc(var(--nl-topbar-h) + var(--nl-space-4));
  }
  @media (max-width: 1100px) {
    .layout {
      grid-template-columns: minmax(0, 1fr);
    }
    .side {
      position: static;
    }
  }
  .restart {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: var(--nl-space-3);
    padding: var(--nl-space-3) var(--nl-space-4);
    border: 1px solid var(--nl-warn-line);
    border-radius: var(--nl-radius-lg);
    background: var(--nl-warn-soft);
    color: var(--nl-warn-ink);
    font-size: var(--nl-text-sm);
  }
  .restart__text {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--nl-space-2);
    min-width: 0;
  }
  .decision {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--nl-space-2);
    font-size: var(--nl-text-sm);
  }
  .decision__model {
    font-family: var(--nl-font-mono);
    font-size: var(--nl-text-2xs);
    color: var(--nl-ink-2);
  }
  .decision__also,
  .decision__note {
    flex-basis: 100%;
    margin: 0;
    color: var(--nl-ink-3);
    font-size: var(--nl-text-xs);
  }
  .dialog {
    display: grid;
    gap: var(--nl-space-3);
    max-width: 520px;
    font-size: var(--nl-text-sm);
  }
  .dialog p,
  .dialog ul {
    margin: 0;
  }
  .dialog ul {
    padding-left: var(--nl-space-5);
    display: grid;
    gap: var(--nl-space-1);
  }
  .dialog code {
    font-family: var(--nl-font-mono);
    font-size: var(--nl-text-2xs);
    overflow-wrap: anywhere;
  }
  .dialog__actions {
    display: flex;
    justify-content: flex-end;
    gap: var(--nl-space-2);
  }
</style>
