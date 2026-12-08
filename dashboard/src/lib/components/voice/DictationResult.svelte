<script lang="ts">
  /**
   * One dictation's text with what produced it: what you said next to what Vaani wrote, the
   * dictionary guard's verdicts (a term used or kept literal is visible, not silent), output
   * languages, and Copy. Used by the Dictate result card and the History row.
   */
  import { onDestroy } from "svelte";
  import { Button, createCopyState } from "@juspay/svelte-ui-components";
  import AppIcon from "$lib/components/common/AppIcon.svelte";
  import { engineInfo, languageName, targetLabel, type Dictation } from "./vaani";

  type Props = { d: Dictation; compact?: boolean };
  let { d, compact = false }: Props = $props();

  const copy = createCopyState();
  onDestroy(() => copy.destroy());

  const changed = $derived(d.raw.trim() !== "" && d.raw.trim() !== d.text.trim());
  const used = $derived((d.decisions ?? []).filter((x) => x.choice === "term"));
  const kept = $derived((d.decisions ?? []).filter((x) => x.choice === "literal"));
  const meta = $derived.by(() => {
    const parts: string[] = [];
    if (d.language) parts.push(languageName(d.language));
    parts.push(engineInfo(d.engine ?? "").label);
    if (d.target) {
      const n = d.commandsApplied ?? 0;
      parts.push(
        targetLabel(d.target).toLowerCase() + (n > 0 ? ` · ${n} command${n === 1 ? "" : "s"}` : ""),
      );
    }
    if (d.seconds > 0) parts.push(`${d.seconds.toFixed(1)} s spoken`);
    if (typeof d.latencyMs === "number")
      parts.push(`ready in ${(d.latencyMs / 1000).toFixed(1)} s`);
    if (d.outcome === "copied") parts.push("copied");
    if (d.note) parts.push(d.note);
    return parts.join(" · ");
  });
</script>

<div class="result" class:result--compact={compact}>
  <div class="columns" class:columns--single={!changed}>
    {#if changed}
      <div class="col">
        <span class="label">What you said</span>
        <p class="said">{d.raw}</p>
      </div>
    {/if}
    <div class="col">
      <span class="label">{changed ? "What Vaani wrote" : "Text"}</span>
      <p class="wrote">{d.text}</p>
    </div>
  </div>

  {#if used.length || kept.length}
    <ul class="decisions" aria-label="Dictionary decisions">
      {#each used as x, i (`u${i}`)}
        <li>
          <span class="heard">“{x.heard}”</span>
          <AppIcon name="arrowRight" size={12} />
          <strong>{x.term}</strong>
          {#if typeof x.probability === "number"}<span class="p"
              >{Math.round(x.probability * 100)}%</span
            >{/if}
          {#if x.note}<span class="p">· {x.note}</span>{/if}
        </li>
      {/each}
      {#each kept as x, i (`k${i}`)}
        <li class="kept">
          <span>kept</span>
          <span class="heard">“{x.heard}”</span>
          <span class="p"
            >(not {x.term}{typeof x.probability === "number"
              ? `, ${Math.round(x.probability * 100)}%`
              : ""})</span
          >
        </li>
      {/each}
    </ul>
  {/if}

  {#if d.outputs && Object.keys(d.outputs).length}
    <dl class="outputs">
      {#each Object.entries(d.outputs) as [tag, text] (tag)}
        <dt>{languageName(tag) || tag}</dt>
        <dd>{text}</dd>
      {/each}
    </dl>
  {/if}

  {#if d.steps?.length}
    <p class="steps"><span class="label">Correction</span> {d.steps.join(" · ")}</p>
  {/if}

  <div class="foot">
    <span class="meta">{meta}</span>
    {#if !compact}
      <Button
        variant="secondary"
        size="sm"
        text={copy.copied ? "Copied" : "Copy"}
        onclick={() => void copy.copy(d.text)}
      >
        {#snippet icon()}<AppIcon name={copy.copied ? "check" : "copy"} size={14} />{/snippet}
      </Button>
    {/if}
  </div>
  <span class="sr-only" role="status">{copy.copied ? "Copied to the clipboard" : ""}</span>
</div>

<style>
  .result {
    display: grid;
    gap: var(--nl-space-3);
    min-width: 0;
  }
  .columns {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: var(--nl-space-3);
  }
  .columns--single {
    grid-template-columns: 1fr;
  }
  .col {
    display: grid;
    gap: var(--nl-space-1);
    align-content: start;
    min-width: 0;
  }
  .label {
    font-size: var(--nl-text-2xs);
    color: var(--nl-ink-3);
    text-transform: uppercase;
    letter-spacing: var(--nl-tracking-caps);
  }
  .said {
    color: var(--nl-ink-2);
    font-size: var(--nl-text-sm);
    padding: var(--nl-space-2) var(--nl-space-3);
    background: var(--nl-surface-2);
    border-radius: var(--nl-radius-sm);
    overflow-wrap: anywhere;
    max-width: none;
  }
  .wrote {
    color: var(--nl-ink);
    font-size: var(--nl-text-md);
    line-height: var(--nl-leading-normal);
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    max-width: none;
  }
  .result--compact .wrote {
    font-size: var(--nl-text-sm);
  }
  .decisions {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-wrap: wrap;
    gap: var(--nl-space-2);
  }
  .decisions li {
    display: inline-flex;
    align-items: center;
    gap: var(--nl-space-1);
    padding: 2px var(--nl-space-2);
    border-radius: var(--nl-radius-pill);
    background: var(--nl-ok-soft);
    color: var(--nl-ok-ink);
    font-size: var(--nl-text-xs);
  }
  .decisions li.kept {
    background: var(--nl-neutral-soft);
    color: var(--nl-neutral-ink);
  }
  .heard {
    font-style: italic;
  }
  .p {
    color: var(--nl-ink-3);
  }
  .outputs {
    display: grid;
    grid-template-columns: max-content 1fr;
    gap: var(--nl-space-1) var(--nl-space-3);
    margin: 0;
    font-size: var(--nl-text-sm);
  }
  .outputs dt {
    color: var(--nl-ink-3);
  }
  .outputs dd {
    margin: 0;
    overflow-wrap: anywhere;
  }
  .steps {
    font-size: var(--nl-text-xs);
    color: var(--nl-ink-2);
    max-width: none;
  }
  .foot {
    display: flex;
    align-items: center;
    gap: var(--nl-space-3);
    flex-wrap: wrap;
  }
  .meta {
    flex: 1;
    min-width: 0;
    font-size: var(--nl-text-xs);
    color: var(--nl-ink-3);
  }
  @media (max-width: 640px) {
    .columns {
      grid-template-columns: 1fr;
    }
  }
</style>
