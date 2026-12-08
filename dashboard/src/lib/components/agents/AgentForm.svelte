<script lang="ts">
  import type { DashboardAgentInput } from "@nl-types";
  import { Input, Slider, Snippet as CodeSnippet, Toggle } from "@juspay/svelte-ui-components";
  import ProviderModelPicker from "$lib/components/common/ProviderModelPicker.svelte";
  import { preferences } from "$lib/state/preferences.svelte";
  import CheckList from "./CheckList.svelte";
  import { toInput, type AgentOptionLists, type CheckItem, type DraftProblem } from "./agentDraft";

  /**
   * The agent as a form. Every control is a field of DashboardAgentInput; Developer mode adds the Advanced
   * section (a run-only max-tokens override and the raw record). The draft is bound, so the parent sees
   * every keystroke and the Run panel always uses what is on screen.
   */
  type Props = {
    draft: DashboardAgentInput;
    maxTokens: number | undefined;
    options: AgentOptionLists;
    problems: DraftProblem[];
    showProblems: boolean;
    disabled?: boolean;
  };
  let {
    draft = $bindable(),
    maxTokens = $bindable(),
    options,
    problems,
    showProblems,
    disabled = false,
  }: Props = $props();

  const problemFor = (field: DraftProblem["field"]): string | undefined =>
    showProblems ? problems.find((p) => p.field === field)?.message : undefined;

  const temperature = $derived(draft.temperature ?? 0.7);

  function setChoice(next: { provider?: string; model?: string }): void {
    draft.provider = next.provider ?? "";
    draft.model = next.model;
  }

  // Tools: the registry stamps each tool with its source; MCP-provided ones are chosen by server below.
  const mcpNames = $derived(new Set(options.mcp.items.map((s) => s.name)));
  const missingHint = (list: { error: string | null }): string =>
    list.error ? "Not checked — the list didn't load" : "Not registered on this server";

  const toolItems = $derived.by<CheckItem[]>(() => {
    const items: CheckItem[] = options.tools.items
      .filter((t) => !mcpNames.has(t.source))
      .map((t) => ({
        id: t.name,
        label: t.name,
        hint: t.description,
        status: t.source !== "built-in" ? { tone: "neutral", label: t.source } : undefined,
      }));
    for (const name of draft.tools) {
      if (!items.some((i) => i.id === name))
        items.push({ id: name, label: name, hint: missingHint(options.tools), missing: true });
    }
    return items;
  });

  const mcpItems = $derived.by<CheckItem[]>(() => {
    const items: CheckItem[] = options.mcp.items.map((s) => ({
      id: s.name,
      label: s.name,
      hint: s.error ?? `${s.toolCount} tool${s.toolCount === 1 ? "" : "s"}`,
      status:
        s.status === "connected"
          ? { tone: "ok", label: "Connected" }
          : { tone: "err", label: s.status },
    }));
    for (const name of draft.mcpServers) {
      if (!items.some((i) => i.id === name))
        items.push({ id: name, label: name, hint: missingHint(options.mcp), missing: true });
    }
    return items;
  });

  const skillItems = $derived.by<CheckItem[]>(() => {
    const items: CheckItem[] = options.skills.items.map((s) => ({
      id: s.name,
      label: s.displayName ?? s.name,
      hint: s.description,
    }));
    for (const name of draft.skills) {
      if (!items.some((i) => i.id === name))
        items.push({ id: name, label: name, hint: missingHint(options.skills), missing: true });
    }
    return items;
  });

  const rawJson = $derived(JSON.stringify(toInput(draft), null, 2));
</script>

<div class="form" class:form--disabled={disabled}>
  <section class="group">
    <div class="field">
      <Input
        label="Name"
        value={draft.name}
        placeholder="Refund triage"
        maxLength={120}
        required={true}
        onErrorMessage={problemFor("name") ?? ""}
        forceError={Boolean(problemFor("name"))}
        oninput={(v: string) => (draft.name = v)}
        disable={disabled}
      />
    </div>
    <div class="field">
      <Input
        label="Description"
        value={draft.description ?? ""}
        placeholder="One line on what this agent is for — routing and the SDK read it."
        maxLength={400}
        oninput={(v: string) => (draft.description = v)}
        disable={disabled}
      />
    </div>
    <div class="field">
      <Input
        label="System prompt"
        value={draft.systemPrompt}
        placeholder="How the agent should behave: its role, what it may do, how it answers."
        useTextArea={true}
        rows={6}
        autoResize={true}
        maxRows={18}
        maxLength={20000}
        oninput={(v: string) => (draft.systemPrompt = v)}
        disable={disabled}
      />
    </div>
  </section>

  <section class="group">
    <h3 class="group__title">Model</h3>
    <ProviderModelPicker
      provider={draft.provider || undefined}
      model={draft.model}
      onchange={setChoice}
      autoSelect={false}
      {disabled}
    />
    {#if problemFor("provider")}
      <span class="field__error">{problemFor("provider")}</span>
    {/if}
    <div class="field">
      <span class="field__label" id="agent-temperature-label"
        >Temperature <span class="field__value">{temperature.toFixed(1)}</span></span
      >
      <Slider
        value={temperature}
        min={0}
        max={2}
        step={0.1}
        ariaLabelledby="agent-temperature-label"
        oninput={(v: number) => (draft.temperature = v)}
        onchange={(v: number) => (draft.temperature = v)}
        {disabled}
      />
      <span class="field__hint">0 is deterministic; above 1 gets inventive.</span>
    </div>
  </section>

  <section class="group">
    <h3 class="group__title">Capabilities</h3>
    <CheckList
      title="Tools"
      lead="Built-in and custom tools the agent may call by name. Tools from MCP servers are chosen by server below."
      items={toolItems}
      selected={draft.tools}
      loading={options.tools.loading}
      error={options.tools.error}
      emptyText="No tools are registered on this server."
      {disabled}
      onchange={(next) => (draft.tools = next)}
    />
    <CheckList
      title="MCP servers"
      lead="Every tool of a chosen server becomes available to the agent."
      items={mcpItems}
      selected={draft.mcpServers}
      loading={options.mcp.loading}
      error={options.mcp.error}
      emptyText="No MCP servers are registered. Add one under Tools & MCP."
      {disabled}
      onchange={(next) => (draft.mcpServers = next)}
    />
    <CheckList
      title="Skills"
      lead="Instructions the agent loads when a request matches a skill's description."
      items={skillItems}
      selected={draft.skills}
      loading={options.skills.loading}
      error={options.skills.error}
      emptyText="No skills are configured on this server."
      {disabled}
      onchange={(next) => (draft.skills = next)}
    />
    <div class="field">
      <Toggle
        checked={draft.hitl}
        text="Ask before running tools"
        inputRole="switch"
        onclick={(on: boolean) => (draft.hitl = on)}
        {disabled}
      />
      <span class="field__hint"
        >Saved with the agent. The run panel says so when a server cannot honour it yet.</span
      >
    </div>
    {#if draft.collections.length}
      <p class="field__hint">
        Knowledge collections attached: {draft.collections.join(", ")} — managed under Knowledge.
      </p>
    {/if}
  </section>

  {#if preferences.developerMode}
    <section class="group group--advanced">
      <h3 class="group__title">Advanced</h3>
      <div class="field">
        <Input
          label="Max output tokens"
          value={maxTokens ? String(maxTokens) : ""}
          placeholder="model ceiling"
          inputMode="numeric"
          infoMessage="Applies to runs from this page only; the agent record has no max-tokens field yet."
          oninput={(v: string) => (maxTokens = /^\d+$/.test(v) ? Number(v) : undefined)}
          disable={disabled}
        />
      </div>
      <div class="field">
        <span class="field__label">Agent record (as it will be saved)</span>
        <div class="raw">
          <CodeSnippet text={rawJson} prompt="" multiline={true} />
        </div>
      </div>
    </section>
  {/if}
</div>

<style>
  .form {
    display: grid;
    gap: var(--nl-space-6);
    --input-width: 100%;
    --input-container-width: 100%;
    --input-margin: 0;
    --input-container-margin: 0;
    --select-width: 100%;
    /* Slider bridged to tokens. */
    --slider-track-background: var(--nl-line-strong);
    --slider-track-active-color: var(--nl-accent);
    --slider-thumb-background: var(--nl-surface);
    --slider-thumb-border: 2px solid var(--nl-accent);
    --slider-thumb-shadow: var(--nl-shadow-1);
    --slider-focus-ring: 2px solid var(--nl-focus-ring);
  }
  .group {
    display: grid;
    gap: var(--nl-space-4);
  }
  .group + .group {
    padding-top: var(--nl-space-5);
    border-top: 1px solid var(--nl-line);
  }
  .group__title {
    color: var(--nl-ink-2);
    font-size: var(--nl-text-xs);
    font-weight: var(--nl-weight-semibold);
    letter-spacing: var(--nl-tracking-caps);
    text-transform: uppercase;
  }
  .field {
    display: grid;
    gap: var(--nl-space-2);
    min-width: 0;
  }
  .field__label {
    display: flex;
    justify-content: space-between;
    color: var(--nl-ink-2);
    font-size: var(--nl-text-xs);
    font-weight: var(--nl-weight-medium);
  }
  .field__value {
    color: var(--nl-ink);
    font-variant-numeric: tabular-nums;
  }
  .field__hint {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--nl-space-2);
    color: var(--nl-ink-3);
    font-size: var(--nl-text-xs);
  }
  .field__error {
    color: var(--nl-err-ink);
    font-size: var(--nl-text-xs);
  }
  .raw {
    --snippet-font-family: var(--nl-font-mono);
    --snippet-font-size: var(--nl-text-xs);
    --snippet-code-max-height: 320px;
  }
</style>
