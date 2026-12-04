<script lang="ts">
  import { ToolCallLog } from "@juspay/svelte-ui-components";
  import type { ChatTurnEvent } from "$lib/api/chat";
  import { formatTokens } from "$lib/utils/format";

  /** What the last turn did besides answer: tool calls as chips, tokens used. Nothing is hidden. */
  type Props = { events: ChatTurnEvent[]; streaming: boolean };
  let { events, streaming }: Props = $props();

  type Chip = {
    label: string;
    meta?: string;
    mono?: boolean;
    state: "running" | "done" | "error";
    detail?: string;
  };

  const chips = $derived.by<Chip[]>(() => {
    const byId: Record<string, Chip> = {};
    const out: Chip[] = [];
    for (const e of events) {
      if (e.kind === "tool-call") {
        const chip: Chip = {
          label: e.name,
          mono: true,
          state: "running",
          detail: e.args === undefined ? undefined : pretty(e.args),
        };
        out.push(chip);
        if (e.id) byId[e.id] = chip;
      } else if (e.kind === "tool-result") {
        const chip =
          (e.id ? byId[e.id] : undefined) ??
          [...out].reverse().find((c) => c.label === e.name && c.state === "running");
        if (chip) {
          chip.state = e.error ? "error" : "done";
          chip.detail = [
            chip.detail,
            e.error ?? (e.result === undefined ? undefined : pretty(e.result)),
          ]
            .filter(Boolean)
            .join("\n\n→ ");
        } else {
          out.push({
            label: e.name,
            mono: true,
            state: e.error ? "error" : "done",
            detail: e.error ?? pretty(e.result),
          });
        }
      }
    }
    return out;
  });
  const usage = $derived(events.find((e) => e.kind === "usage"));

  function pretty(value: unknown): string {
    if (typeof value === "string") return value.length > 600 ? `${value.slice(0, 600)}…` : value;
    try {
      const s = JSON.stringify(value, null, 2);
      return s.length > 600 ? `${s.slice(0, 600)}…` : s;
    } catch {
      return String(value);
    }
  }
</script>

{#if chips.length || usage}
  <div class="activity" aria-live="polite">
    {#if chips.length}
      <ToolCallLog {chips} />
    {/if}
    {#if usage && usage.kind === "usage"}
      <span class="usage"
        >{formatTokens(usage.input ?? 0)} in · {formatTokens(usage.output ?? 0)} out</span
      >
    {:else if streaming}
      <span class="usage">streaming…</span>
    {/if}
  </div>
{/if}

<style>
  .activity {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: var(--nl-space-2) var(--nl-space-3);
    padding: var(--nl-space-2) var(--nl-space-4);
    border-top: 1px solid var(--nl-line);
    font-size: var(--nl-text-xs);
    color: var(--nl-ink-2);
  }
  .usage {
    margin-left: auto;
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
  }
</style>
