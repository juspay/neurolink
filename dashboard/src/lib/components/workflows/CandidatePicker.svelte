<script lang="ts">
  import { Checkbox } from "@juspay/svelte-ui-components";
  import type { ModelChoice } from "./workflowsMeta";

  /**
   * The candidate models: every model of every configured generate provider, as checkboxes, grouped
   * by provider. The order ticked is the order kept — it is the tier order for fallback and adaptive.
   */
  type Props = {
    choices: ModelChoice[];
    selected: string[];
    ordered?: boolean;
    disabled?: boolean;
    onchange: (next: string[]) => void;
  };
  let { choices, selected, ordered = false, disabled = false, onchange }: Props = $props();

  const groups = $derived.by(() => {
    const out: Array<{ provider: string; name: string; items: ModelChoice[] }> = [];
    for (const c of choices) {
      let g = out.find((x) => x.provider === c.provider);
      if (!g) {
        g = { provider: c.provider, name: c.providerName, items: [] };
        out.push(g);
      }
      g.items.push(c);
    }
    return out;
  });

  function toggle(key: string, on: boolean): void {
    if (on) onchange(selected.includes(key) ? selected : [...selected, key]);
    else onchange(selected.filter((k) => k !== key));
  }
</script>

<div class="picker" role="group" aria-label="Candidate models">
  {#each groups as group (group.name)}
    <div class="group">
      <span class="group__name">{group.name}</span>
      <ul class="group__items">
        {#each group.items as choice (choice.key)}
          {@const index = selected.indexOf(choice.key)}
          <li class="item">
            <Checkbox
              text={choice.model}
              checked={index !== -1}
              onclick={(on: boolean) => toggle(choice.key, on)}
              {disabled}
            />
            {#if ordered && index !== -1}
              <span class="item__order" aria-label="tier {index + 1}">tier {index + 1}</span>
            {/if}
          </li>
        {/each}
      </ul>
    </div>
  {/each}
</div>

<style>
  .picker {
    display: grid;
    gap: var(--nl-space-3);
    font-size: var(--nl-text-sm);
  }
  .group {
    display: grid;
    gap: var(--nl-space-2);
  }
  .group__name {
    color: var(--nl-ink-3);
    font-size: var(--nl-text-2xs);
    font-weight: var(--nl-weight-medium);
    letter-spacing: var(--nl-tracking-caps);
    text-transform: uppercase;
  }
  .group__items {
    display: grid;
    gap: var(--nl-space-2);
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .item {
    display: flex;
    align-items: center;
    gap: var(--nl-space-2);
    min-width: 0;
  }
  .item__order {
    color: var(--nl-accent-soft-ink);
    font-size: var(--nl-text-2xs);
    font-weight: var(--nl-weight-medium);
    padding: 1px var(--nl-space-2);
    border-radius: var(--nl-radius-pill);
    background: var(--nl-accent-soft);
    white-space: nowrap;
  }
</style>
