<script lang="ts">
  /**
   * One choice of a set, as a card (Vaani's `ChoiceCard`): a title, what it does, an optional
   * example, and the chosen state carried by a check glyph and the border, never colour alone.
   * Put a group of them inside an element with `role="radiogroup"`.
   */
  import AppIcon from "$lib/components/common/AppIcon.svelte";

  type Props = {
    title: string;
    detail?: string;
    example?: string | null;
    selected: boolean;
    disabled?: boolean;
    badge?: string;
    onselect: () => void;
  };
  let { title, detail, example, selected, disabled = false, badge, onselect }: Props = $props();
</script>

<button
  type="button"
  role="radio"
  aria-checked={selected}
  class="choice"
  class:choice--on={selected}
  {disabled}
  onclick={onselect}
>
  <span class="choice__head">
    <span class="choice__title">{title}</span>
    {#if badge}<span class="choice__badge">{badge}</span>{/if}
    <span class="choice__mark" aria-hidden="true">
      {#if selected}<AppIcon name="check" size={14} />{/if}
    </span>
  </span>
  {#if detail}<span class="choice__detail">{detail}</span>{/if}
  {#if example}<span class="choice__example">{example}</span>{/if}
</button>

<style>
  .choice {
    display: grid;
    align-content: start;
    gap: var(--nl-space-1);
    width: 100%;
    min-width: 0;
    padding: var(--nl-space-3) var(--nl-space-4);
    text-align: left;
    font: inherit;
    color: var(--nl-ink);
    background: var(--nl-surface);
    border: 1px solid var(--nl-line);
    border-radius: var(--nl-radius-md);
    cursor: pointer;
    transition:
      border-color var(--nl-dur-fast) var(--nl-ease-out),
      background var(--nl-dur-fast) var(--nl-ease-out);
  }
  .choice:hover:not(:disabled) {
    background: var(--nl-surface-2);
  }
  .choice:focus-visible {
    border-radius: var(--nl-radius-md);
  }
  .choice:disabled {
    cursor: not-allowed;
    opacity: 0.55;
  }
  .choice--on {
    border-color: var(--nl-accent);
    background: var(--nl-accent-soft);
  }
  .choice__head {
    display: flex;
    align-items: center;
    gap: var(--nl-space-2);
  }
  .choice__title {
    font-size: var(--nl-text-sm);
    font-weight: var(--nl-weight-semibold);
  }
  .choice__badge {
    font-size: var(--nl-text-2xs);
    color: var(--nl-ink-3);
    text-transform: uppercase;
    letter-spacing: var(--nl-tracking-caps);
  }
  .choice__mark {
    margin-left: auto;
    display: grid;
    place-items: center;
    width: 18px;
    height: 18px;
    border-radius: 50%;
    border: 1px solid var(--nl-line-strong);
    color: var(--nl-accent-ink);
    flex: none;
  }
  .choice--on .choice__mark {
    background: var(--nl-accent);
    border-color: var(--nl-accent);
  }
  .choice__detail {
    font-size: var(--nl-text-xs);
    color: var(--nl-ink-2);
    line-height: var(--nl-leading-snug);
  }
  .choice__example {
    font-size: var(--nl-text-xs);
    color: var(--nl-ink-3);
    font-family: var(--nl-font-mono);
  }
</style>
