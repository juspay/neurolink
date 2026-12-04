<script lang="ts">
  import type { Snippet } from "svelte";

  /** One setting (Vaani's `Row`): what it is, what it does, and its control on the right. */
  type Props = { title: string; detail?: string; control: Snippet; id?: string };
  let { title, detail, control, id }: Props = $props();
</script>

<div class="row">
  <div class="row__text">
    <span class="row__title" {id}>{title}</span>
    {#if detail}<span class="row__detail">{detail}</span>{/if}
  </div>
  <div class="row__control">{@render control()}</div>
</div>

<style>
  .row {
    display: flex;
    align-items: center;
    gap: var(--nl-space-4);
    padding: var(--nl-space-3) 0;
    border-top: 1px solid var(--nl-line);
  }
  .row:first-child {
    border-top: 0;
  }
  .row__text {
    display: grid;
    gap: 2px;
    min-width: 0;
    flex: 1;
  }
  .row__title {
    font-size: var(--nl-text-sm);
    font-weight: var(--nl-weight-medium);
    color: var(--nl-ink);
  }
  .row__detail {
    font-size: var(--nl-text-xs);
    color: var(--nl-ink-2);
    line-height: var(--nl-leading-snug);
  }
  .row__control {
    flex: none;
    max-width: 60%;
  }
  @media (max-width: 640px) {
    .row {
      flex-wrap: wrap;
    }
    .row__control {
      max-width: 100%;
    }
  }
</style>
