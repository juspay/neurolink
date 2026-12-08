<script lang="ts">
  import { untrack } from "svelte";
  import { page } from "$app/state";
  import { goto } from "$app/navigation";
  import { Button, KeyValue, Modal, Shimmer } from "@juspay/svelte-ui-components";
  import AppIcon from "$lib/components/common/AppIcon.svelte";
  import EmptyPanel from "$lib/components/common/EmptyPanel.svelte";
  import Notice from "$lib/components/common/Notice.svelte";
  import PageHeader from "$lib/components/common/PageHeader.svelte";
  import Panel from "$lib/components/common/Panel.svelte";
  import RawJson from "$lib/components/common/RawJson.svelte";
  import ShowAsCode from "$lib/components/common/ShowAsCode.svelte";
  import SessionTranscript from "$lib/components/memory/SessionTranscript.svelte";
  import { ApiError, describeError } from "$lib/api";
  import {
    allSessionMessages,
    memory as memoryApi,
    type MemoryMessage,
    type MemorySessionDetail,
  } from "$lib/api/memory";
  import { preferences } from "$lib/state/preferences.svelte";
  import { formatRelative } from "$lib/utils/format";

  const id = $derived(page.params.id ?? "");

  let session = $state<MemorySessionDetail | null>(null);
  let messages = $state<MemoryMessage[]>([]);
  let loading = $state(true);
  let error = $state<string | null>(null);
  let notFound = $state(false);

  let confirmClear = $state(false);
  let clearing = $state(false);
  let clearError = $state<string | null>(null);

  async function load(sessionId: string): Promise<void> {
    loading = true;
    error = null;
    notFound = false;
    session = null;
    messages = [];
    try {
      const { session: found } = await memoryApi.get(sessionId);
      session = found;
      messages = await allSessionMessages(sessionId, found);
    } catch (e) {
      if (e instanceof ApiError && (e.status === 404 || e.code === "SESSION_NOT_FOUND")) {
        notFound = true;
      } else if (e instanceof ApiError && e.code === "MEMORY_ERROR") {
        // This memory manager cannot return the session object; the messages route still can.
        try {
          messages = await allSessionMessages(sessionId);
          session = { sessionId };
        } catch (inner) {
          error = describeError(inner);
        }
      } else {
        error = describeError(e);
      }
    } finally {
      loading = false;
    }
  }

  // Reload when the route's id changes; the load itself must not become a dependency.
  $effect(() => {
    const current = id;
    untrack(() => void load(current));
  });

  const counts = $derived({
    messages: messages.filter((m) => m.role === "user" || m.role === "assistant").length,
    toolCalls: messages.filter((m) => m.role === "tool_call").length,
  });
  const title = $derived(session?.title || `Session ${id}`);
  const lead = $derived.by(() => {
    if (loading || (!session && !messages.length)) {
      return undefined;
    }
    const parts = [`${counts.messages} ${counts.messages === 1 ? "message" : "messages"}`];
    if (counts.toolCalls) {
      parts.push(`${counts.toolCalls} tool ${counts.toolCalls === 1 ? "call" : "calls"}`);
    }
    const when = formatRelative(session?.updatedAt ?? session?.createdAt);
    if (when) {
      parts.push(`updated ${when}`);
    }
    return parts.join(" · ");
  });

  const models = $derived(
    messages
      .map((m) =>
        [m.metadata?.provider, m.metadata?.model ?? m.metadata?.modelUsed]
          .filter((v): v is string => typeof v === "string")
          .join(" · "),
      )
      .filter((s, i, arr) => s !== "" && arr.indexOf(s) === i),
  );

  const facts = $derived([
    { label: "Session id", value: id },
    { label: "Created", value: session?.createdAt ? formatRelative(session.createdAt) : null },
    { label: "Updated", value: session?.updatedAt ? formatRelative(session.updatedAt) : null },
    { label: models.length === 1 ? "Model" : "Models", value: models.join(", ") || null },
  ]);

  function exportJson(): void {
    const payload = { ...(session ?? { sessionId: id }), messages };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
    const href = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = href;
    anchor.download = `neurolink-session-${id}.json`;
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(href), 1000);
  }

  async function clear(): Promise<void> {
    clearing = true;
    clearError = null;
    try {
      await memoryApi.clear(id);
      confirmClear = false;
      await goto("/memory");
    } catch (e) {
      clearError = describeError(e);
      confirmClear = false;
    } finally {
      clearing = false;
    }
  }

  const sdkCode = $derived(
    `import { NeuroLink } from "@juspay/neurolink";\n\nconst neurolink = new NeuroLink();\nconst history = await neurolink.getConversationHistory(${JSON.stringify(id)});\nprocess.stdout.write(JSON.stringify(history, null, 2));\n\n// Clear it:\nawait neurolink.clearConversationSession(${JSON.stringify(id)});`,
  );
</script>

<svelte:head>
  <title>{title} · Memory · NeuroLink Dashboard</title>
</svelte:head>

<div class="nl-page">
  <a class="back" href="/memory"><AppIcon name="chevronsLeft" size={14} /> All sessions</a>

  <PageHeader {title} {lead}>
    {#snippet actions()}
      <Button
        text="Export JSON"
        variant="secondary"
        size="sm"
        disabled={loading || notFound || (!session && !messages.length)}
        onclick={exportJson}
      >
        {#snippet icon()}<AppIcon name="download" size={14} />{/snippet}
      </Button>
      <Button
        text="Clear session"
        variant="secondary"
        size="sm"
        disabled={loading || notFound}
        onclick={() => (confirmClear = true)}
      >
        {#snippet icon()}<AppIcon name="trash" size={14} />{/snippet}
      </Button>
    {/snippet}
  </PageHeader>

  {#if clearError}
    <Notice tone="err" title="The session wasn't cleared.">{clearError}</Notice>
  {/if}

  {#if error}
    <Panel>
      <Notice tone="err" title="Couldn't load this session.">
        {error}
        {#snippet action()}<Button
            text="Retry"
            variant="ghost"
            size="sm"
            onclick={() => void load(id)}
          />{/snippet}
      </Notice>
    </Panel>
  {:else if notFound}
    <Panel>
      <EmptyPanel
        icon="memory"
        title="This session isn't in memory"
        body="It may have been cleared, expired, or belong to another account. Session ids are scoped to the signed-in user."
      >
        {#snippet action()}<Button
            text="Back to Memory"
            variant="secondary"
            size="sm"
            href="/memory"
          />{/snippet}
      </EmptyPanel>
    </Panel>
  {:else}
    <div class="grid">
      <Panel
        title="Transcript"
        hint={loading
          ? undefined
          : `${messages.length} stored ${messages.length === 1 ? "entry" : "entries"}`}
        flush={true}
      >
        {#if loading}
          <div class="skeleton" aria-busy="true"><Shimmer /><Shimmer /><Shimmer /><Shimmer /></div>
        {:else}
          <SessionTranscript {messages} />
        {/if}
      </Panel>

      <div class="side">
        <Panel title="About">
          <KeyValue items={facts} columns={1} size="sm" />
          <div class="side__code">
            <ShowAsCode sdk={sdkCode} />
          </div>
        </Panel>
        {#if preferences.developerMode && session}
          <Panel title="Raw" hint="as stored">
            <RawJson label="session" value={{ ...session, messages }} />
          </Panel>
        {/if}
      </div>
    </div>
  {/if}

  {#if confirmClear}
    <Modal
      header={{ text: "Clear this session?" }}
      role="alertdialog"
      ariaLabel="Clear this session"
      ondismiss={() => (confirmClear = false)}
      onoverlayclick={() => (confirmClear = false)}
    >
      {#snippet content()}
        <p class="modal__text">
          Every message in <strong>{title}</strong> is deleted from conversation memory on the server.
          Export it first if you want a copy; this can't be undone.
        </p>
      {/snippet}
      {#snippet footerSnippet()}
        <div class="modal__actions">
          <Button text="Cancel" variant="secondary" onclick={() => (confirmClear = false)} />
          <Button
            text="Clear session"
            variant="destructive"
            loading={clearing}
            disabled={clearing}
            onclick={() => void clear()}
          />
        </div>
      {/snippet}
    </Modal>
  {/if}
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
  .grid {
    display: grid;
    grid-template-columns: minmax(0, 1fr) minmax(260px, 320px);
    gap: var(--nl-space-4);
    align-items: start;
  }
  .side {
    display: grid;
    gap: var(--nl-space-4);
    --keyvalue-value-font-family: var(--nl-font-mono);
    --keyvalue-value-size: var(--nl-text-sm);
  }
  .side__code {
    display: grid;
    justify-items: start;
    margin-top: var(--nl-space-4);
    padding-top: var(--nl-space-4);
    border-top: 1px solid var(--nl-line);
  }
  .skeleton {
    display: grid;
    gap: var(--nl-space-4);
    padding: var(--nl-space-2) var(--nl-space-5) var(--nl-space-5);
    --shimmer-height: 40px;
    --shimmer-width: 70%;
    --shimmer-border-radius: var(--nl-radius-lg);
    --shimmer-background: var(--nl-surface-2);
    --shimmer-highlight: var(--nl-surface-3);
    --shimmer-duration: var(--nl-dur-ambient);
  }
  .modal__text {
    padding: var(--nl-space-2) var(--nl-space-5) var(--nl-space-4);
    color: var(--nl-ink-2);
    font-size: var(--nl-text-sm);
  }
  .modal__text strong {
    color: var(--nl-ink);
  }
  .modal__actions {
    display: flex;
    justify-content: flex-end;
    gap: var(--nl-space-2);
    padding: var(--nl-space-3) var(--nl-space-5) var(--nl-space-5);
  }
  @media (max-width: 1100px) {
    .grid {
      grid-template-columns: minmax(0, 1fr);
    }
  }
</style>
