<script lang="ts">
  import type { DashboardAgent, DashboardAgentInput } from "@nl-types";
  import { onMount, untrack } from "svelte";
  import { Button, Modal } from "@juspay/svelte-ui-components";
  import { beforeNavigate, goto } from "$app/navigation";
  import Notice from "$lib/components/common/Notice.svelte";
  import PageHeader from "$lib/components/common/PageHeader.svelte";
  import Panel from "$lib/components/common/Panel.svelte";
  import ShowAsCode from "$lib/components/common/ShowAsCode.svelte";
  import { agents as agentsApi, ApiError, describeError } from "$lib/api";
  import type { ChatSettings } from "$lib/api/chat";
  import { skills as skillsApi } from "$lib/api/skills";
  import { mcp as mcpApi, tools as toolsApi } from "$lib/api/tools";
  import { activeProviders } from "$lib/state/activeProviders.svelte";
  import { catalog } from "$lib/state/catalog.svelte";
  import { preferences } from "$lib/state/preferences.svelte";
  import { formatRelative } from "$lib/utils/format";
  import AgentForm from "./AgentForm.svelte";
  import AgentRunPanel from "./AgentRunPanel.svelte";
  import { agentCliCode, agentSdkCode } from "./agentCode";
  import {
    draftFrom,
    emptyDraft,
    emptyOptionLists,
    fingerprint,
    toInput,
    toolsOfServers,
    validate,
    type AgentOptionLists,
  } from "./agentDraft";

  /**
   * Create or edit one agent: the form on the left, a live Run panel on the right that always uses what is on
   * the form, and "show as code" for the same configuration. Owns saving, deleting and the unsaved-changes guard.
   */
  type Props = {
    agent?: DashboardAgent;
    /** Skill names a new agent starts with (`/agents/new?skill=<name>` from the Skills surface). */
    initialSkills?: string[];
    onsaved?: (agent: DashboardAgent) => void;
    ondeleted?: () => void;
  };
  let { agent, initialSkills, onsaved, ondeleted }: Props = $props();

  // The prop seeds the editor once; after that `saved` is what the server last returned.
  const initial = untrack(() => agent);
  let saved = $state<DashboardAgent | undefined>(initial);
  let draft = $state<DashboardAgentInput>(
    initial ? draftFrom(initial) : { ...emptyDraft(), skills: untrack(() => initialSkills ?? []) },
  );
  let baseline = $state(fingerprint(initial ? draftFrom(initial) : emptyDraft()));
  let maxTokens = $state<number | undefined>(undefined);
  let options = $state<AgentOptionLists>(emptyOptionLists());

  let saving = $state(false);
  let saveError = $state<string | null>(null);
  let savedAt = $state<string | null>(null);
  let attempted = $state(false);

  let confirmDelete = $state(false);
  let deleting = $state(false);
  let leaveTo = $state<string | null>(null);
  let allowLeave = false;
  let lastMessage = $state<string | undefined>(undefined);

  const isNew = $derived(saved === undefined);
  const dirty = $derived(fingerprint(draft) !== baseline);
  const problems = $derived(validate(draft));
  const canSave = $derived(!saving && (isNew || dirty));
  const provider = $derived(draft.provider ? catalog.byId(draft.provider) : undefined);
  const runTitle = $derived(draft.name.trim() || "New agent");
  const runSubtitle = $derived.by(() => {
    const model = draft.model || activeProviders.modelsOf(draft.provider)?.defaultModel;
    const name = provider?.name ?? draft.provider;
    if (!name) return "no provider chosen";
    return model ? `${name} · ${model}` : name;
  });

  // A new agent starts on the first ACTIVE provider and its reported default model, once checked.
  $effect(() => {
    const first = activeProviders.loaded ? activeProviders.firstChoice() : undefined;
    untrack(() => {
      if (isNew && !draft.provider && first) {
        draft.provider = first.provider;
        draft.model = first.model;
        baseline = fingerprint(draft);
      }
    });
  });

  onMount(() => {
    void activeProviders.load();
    void loadOptions();
  });

  async function loadOptions(): Promise<void> {
    const [tools, mcp, skills] = await Promise.allSettled([
      toolsApi.list(),
      mcpApi.servers(),
      skillsApi.list(),
    ]);
    options = {
      tools:
        tools.status === "fulfilled"
          ? { items: tools.value.tools, loading: false, error: null }
          : { items: [], loading: false, error: describeError(tools.reason) },
      mcp:
        mcp.status === "fulfilled"
          ? { items: mcp.value.servers, loading: false, error: null }
          : { items: [], loading: false, error: describeError(mcp.reason) },
      skills:
        skills.status === "fulfilled"
          ? { items: skills.value, loading: false, error: null }
          : { items: [], loading: false, error: describeError(skills.reason) },
    };
  }

  /** What a run sends: the form as it is, plus the tools of the chosen MCP servers (the stream route takes tool names only). */
  function runSettings(): ChatSettings {
    const tools = [
      ...new Set([...draft.tools, ...toolsOfServers(options.tools.items, draft.mcpServers)]),
    ];
    return {
      provider: draft.provider || undefined,
      model: draft.model || undefined,
      systemPrompt: draft.systemPrompt || undefined,
      temperature: draft.temperature,
      maxTokens,
      tools,
    };
  }

  /** Fail open, say why: everything the run cannot honour exactly as saved. */
  const runNotes = $derived.by<string[]>(() => {
    const notes: string[] = [];
    if (provider && !provider.configured)
      notes.push(`${provider.name} has no key on this server, so the run will fail or fall back.`);
    if (draft.hitl)
      notes.push(
        "“Ask before running tools” is saved, but the stream route has no approval step yet — this run executes tools without asking.",
      );
    if (draft.skills.length)
      notes.push(
        "Skills are saved on the agent; the stream route takes no skills, so this run does not load them.",
      );
    const toolCount =
      draft.tools.length + toolsOfServers(options.tools.items, draft.mcpServers).length;
    if (toolCount === 0 && !options.tools.loading)
      notes.push(
        "No tools are selected, so the server falls open to its default tool set for this run.",
      );
    if (maxTokens) notes.push(`Max output tokens ${maxTokens} applies to this run only.`);
    return notes;
  });

  function describeSaveError(e: unknown): string {
    const base = describeError(e);
    if (e instanceof ApiError && e.details) {
      const detail = Object.entries(e.details)
        .map(([k, v]) => `${k}: ${typeof v === "string" ? v : JSON.stringify(v)}`)
        .join("; ");
      return detail ? `${base} (${detail})` : base;
    }
    return base;
  }

  async function save(): Promise<void> {
    if (!canSave) return;
    if (problems.length) {
      attempted = true;
      return;
    }
    saving = true;
    saveError = null;
    const input = toInput(draft);
    try {
      const result = saved
        ? await agentsApi.update(saved.id, input)
        : await agentsApi.create(input);
      saved = result;
      draft = draftFrom(result);
      baseline = fingerprint(draft);
      savedAt = result.updatedAt;
      attempted = false;
      onsaved?.(result);
    } catch (e) {
      saveError = describeSaveError(e);
    } finally {
      saving = false;
    }
  }

  async function remove(): Promise<void> {
    if (!saved || deleting) return;
    deleting = true;
    saveError = null;
    try {
      await agentsApi.remove(saved.id);
      baseline = fingerprint(draft);
      allowLeave = true;
      confirmDelete = false;
      ondeleted?.();
    } catch (e) {
      confirmDelete = false;
      saveError = describeSaveError(e);
    } finally {
      deleting = false;
    }
  }

  // Unsaved changes: in-app navigation is held behind a confirm; a tab close gets the browser's own prompt.
  beforeNavigate((nav) => {
    if (allowLeave || !dirty) return;
    nav.cancel();
    if (nav.willUnload) return;
    leaveTo = nav.to?.url.href ?? null;
  });

  function leave(): void {
    const to = leaveTo;
    leaveTo = null;
    if (!to) return;
    allowLeave = true;
    void goto(to);
  }

  const sdkCode = $derived(agentSdkCode(draft, { id: saved?.id, message: lastMessage }));
  const cliCode = $derived(agentCliCode(draft, { id: saved?.id, message: lastMessage }));
</script>

<div class="nl-page">
  <PageHeader
    title={saved?.name ?? (draft.name.trim() || "New agent")}
    lead={isNew
      ? "A system prompt, a model and the tools it may call — saved as one runnable thing. Try it on the right while you write it."
      : "Edit, run and save. The Run panel always uses what is on the form."}
  >
    {#snippet actions()}
      <span class="status" aria-live="polite">
        {#if dirty}Unsaved changes{:else if savedAt}Saved {formatRelative(
            savedAt,
          )}{:else if saved}{saved.runs} run{saved.runs === 1 ? "" : "s"}{/if}
      </span>
      {#if saved}
        <span class="danger">
          <Button
            text="Delete"
            variant="secondary"
            onclick={() => (confirmDelete = true)}
            disabled={saving || deleting}
          />
        </span>
      {/if}
      <Button
        text={isNew ? "Create agent" : "Save changes"}
        onclick={() => void save()}
        disabled={!canSave}
        loading={saving}
      />
    {/snippet}
  </PageHeader>

  {#if saveError}
    <Notice tone="err" title={isNew ? "Couldn't create the agent." : "Couldn't save."}
      >{saveError}</Notice
    >
  {/if}

  <div class="editor">
    <div class="editor__form">
      <Panel>
        <AgentForm
          bind:draft
          bind:maxTokens
          {options}
          {problems}
          showProblems={attempted}
          disabled={saving || deleting}
        />
      </Panel>
      <div class="editor__code">
        <ShowAsCode sdk={sdkCode} cli={cliCode} />
        {#if preferences.developerMode && saved}
          <span class="editor__id">id <code>{saved.id}</code></span>
        {/if}
      </div>
    </div>
    <aside class="editor__run" aria-label="Run panel">
      <AgentRunPanel
        title={runTitle}
        subtitle={runSubtitle}
        settings={runSettings}
        notes={runNotes}
        onmessage={(text) => (lastMessage = text)}
      />
    </aside>
  </div>
</div>

{#if confirmDelete && saved}
  <div class="modal-host">
    <Modal
      size="small"
      role="alertdialog"
      header={{ text: "Delete this agent?" }}
      footer={{
        primaryButton: { text: deleting ? "Deleting…" : "Delete", disabled: deleting },
        secondaryButton: { text: "Cancel", disabled: deleting },
      }}
      onprimarybuttonclick={() => void remove()}
      onsecondarybuttonclick={() => (confirmDelete = false)}
      ondismiss={() => (confirmDelete = false)}
    >
      {#snippet content()}
        <p class="modal-text">
          “{saved?.name}” and its {saved?.runs ?? 0} recorded run{saved?.runs === 1 ? "" : "s"} go away
          for good. Conversations it had stay in Memory.
        </p>
      {/snippet}
    </Modal>
  </div>
{/if}

{#if leaveTo}
  <div class="modal-host">
    <Modal
      size="small"
      role="alertdialog"
      header={{ text: "Leave without saving?" }}
      footer={{ primaryButton: { text: "Leave" }, secondaryButton: { text: "Stay" } }}
      onprimarybuttonclick={leave}
      onsecondarybuttonclick={() => (leaveTo = null)}
      ondismiss={() => (leaveTo = null)}
    >
      {#snippet content()}
        <p class="modal-text">This agent has changes that are not saved. Leaving drops them.</p>
      {/snippet}
    </Modal>
  </div>
{/if}

<style>
  .status {
    color: var(--nl-ink-3);
    font-size: var(--nl-text-xs);
    white-space: nowrap;
  }
  /* A quiet destructive button: outlined, red ink, never the same weight as the primary action beside it. */
  .danger {
    display: contents;
    --button-color: transparent;
    --button-text-color: var(--nl-err-ink);
    --button-hover-color: var(--nl-err-soft);
    --button-hover-text-color: var(--nl-err-ink);
    --button-border: 1px solid var(--nl-line-strong);
    --button-hover-border: 1px solid var(--nl-err);
  }
  .editor {
    display: grid;
    grid-template-columns: minmax(0, 1fr) minmax(340px, 440px);
    gap: var(--nl-space-4);
    align-items: start;
  }
  .editor__form {
    display: grid;
    gap: var(--nl-space-3);
    min-width: 0;
  }
  .editor__code {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--nl-space-3);
    padding: 0 var(--nl-space-1);
  }
  .editor__id {
    margin-left: auto;
    color: var(--nl-ink-3);
    font-size: var(--nl-text-xs);
  }
  /* The topbar is sticky too, so the panel parks below it instead of sliding under it (same offset as the Tools drawer). */
  .editor__run {
    position: sticky;
    top: calc(var(--nl-topbar-h) + var(--nl-space-4));
    height: min(760px, calc(100dvh - var(--nl-topbar-h) - var(--nl-space-8)));
    min-height: 480px;
    min-width: 0;
  }
  .modal-host {
    display: contents;
    --modal-z-index: var(--nl-z-modal);
    --modal-header-background-color: var(--nl-surface);
    --modal-footer-background-color: var(--nl-surface);
    --modal-header-border-bottom: 1px solid var(--nl-line);
    --modal-footer-border-top: 1px solid var(--nl-line);
    --modal-content-padding: var(--nl-space-5);
    --modal-footer-primary-button-color: var(--nl-err);
    --modal-footer-primary-button-text-color: var(--nl-accent-ink);
    --modal-footer-secondary-button-color: var(--nl-surface);
    --modal-footer-secondary-button-text-color: var(--nl-ink);
    --modal-footer-secondary-button-border: 1px solid var(--nl-line-strong);
  }
  .modal-text {
    color: var(--nl-ink-2);
    font-size: var(--nl-text-sm);
    max-width: none;
  }
  @media (max-width: 1100px) {
    .editor {
      grid-template-columns: minmax(0, 1fr);
    }
    .editor__run {
      position: static;
      height: 600px;
      min-height: 0;
    }
  }
  @media (max-width: 640px) {
    .editor__run {
      height: 520px;
    }
  }
</style>
