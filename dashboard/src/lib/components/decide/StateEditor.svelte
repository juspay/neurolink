<script lang="ts">
  import { Input, Tabs } from "@juspay/svelte-ui-components";
  import { parseState, type StateDraft, type StateMode } from "./decideDraft";
  import { formatCount } from "$lib/utils/format";

  /**
   * The one `state` every question is asked about: plain text, or a JSON object / array. The JSON tab
   * validates as you type and says what is wrong; the token line is the pre-flight estimate.
   */
  type Props = {
    draft: StateDraft;
    onchange: (next: StateDraft) => void;
    estimatedTokens: number;
    disabled?: boolean;
  };
  let { draft, onchange, estimatedTokens, disabled = false }: Props = $props();

  const MODES: StateMode[] = ["text", "json"];
  const TAB_LABELS = ["Text", "JSON"];
  const tab = $derived(MODES.indexOf(draft.mode));
  const parsed = $derived(parseState(draft));
  const jsonProblem = $derived(
    draft.mode === "json" && draft.text.trim() && !parsed.ok ? parsed.message : null,
  );

  function setMode(index: number): void {
    const mode = MODES[index] ?? "text";
    if (mode === draft.mode) return;
    onchange({ mode, text: draft.text });
  }
</script>

<div class="state">
  <div class="state__bar">
    <Tabs items={TAB_LABELS} activeIndex={tab} onchange={setMode} ariaLabel="State format" />
    <span
      class="state__tokens"
      title="Estimated at 4 characters per token, as the pre-flight check does"
    >
      ~{formatCount(estimatedTokens)} tokens
    </span>
  </div>
  <div class="state__editor" class:state__editor--json={draft.mode === "json"}>
    <Input
      value={draft.text}
      placeholder={draft.mode === "json"
        ? '{ "ticket": "T-1", "message": "…" }'
        : "The content to judge: a ticket, a transcript, a record…"}
      useTextArea={true}
      rows={8}
      autoResize={true}
      minRows={6}
      maxRows={22}
      maxLength={2_000_000}
      spellcheck={draft.mode === "text"}
      ariaLabel={draft.mode === "json" ? "State as JSON" : "State as text"}
      forceError={jsonProblem !== null}
      oninput={(v: string) => onchange({ mode: draft.mode, text: v })}
      disable={disabled}
    />
  </div>
  {#if jsonProblem}
    <p class="state__problem" role="status">{jsonProblem}</p>
  {:else if draft.mode === "json"}
    <p class="state__hint">An object or an array; the model reads it as structured data.</p>
  {:else}
    <p class="state__hint">Plain text is sent as it is, unchanged.</p>
  {/if}
</div>

<style>
  .state {
    display: grid;
    gap: var(--nl-space-3);
    min-width: 0;
    --input-width: 100%;
    --input-container-width: 100%;
    --input-margin: 0;
    --input-container-margin: 0;
  }
  .state__bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--nl-space-3);
    flex-wrap: wrap;
  }
  .state__tokens {
    color: var(--nl-ink-3);
    font-size: var(--nl-text-xs);
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
  }
  .state__editor--json {
    --input-font-family: var(--nl-font-mono);
    --input-font-size: var(--nl-text-code);
  }
  .state__hint,
  .state__problem {
    font-size: var(--nl-text-xs);
    max-width: none;
  }
  .state__hint {
    color: var(--nl-ink-3);
  }
  .state__problem {
    color: var(--nl-err-ink);
  }
</style>
