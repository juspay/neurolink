<script lang="ts">
  import { Checkbox } from "@juspay/svelte-ui-components";
  import type { DashboardEvaluateInputField, DashboardEvaluateScorerInfo } from "@nl-types";
  import StatusPill from "$lib/components/common/StatusPill.svelte";
  import { CATEGORY_LABEL, CATEGORY_ORDER, FIELD_LABEL, missingFor } from "./evaluateMeta";

  /**
   * The scorer list, grouped by category: each with its one-line description, whether it calls a judge
   * model (`llm`) or runs locally (`rule`), and the inputs it needs — greyed when the form lacks one.
   */
  type Props = {
    scorers: DashboardEvaluateScorerInfo[];
    selected: string[];
    present: Set<DashboardEvaluateInputField>;
    /** Read-only: the preset decides; checkboxes are shown ticked and disabled. */
    locked?: boolean;
    disabled?: boolean;
    onchange: (next: string[]) => void;
  };
  let { scorers, selected, present, locked = false, disabled = false, onchange }: Props = $props();

  const groups = $derived(
    CATEGORY_ORDER.map((category) => ({
      category,
      label: CATEGORY_LABEL[category],
      items: scorers.filter((s) => s.category === category && (!locked || selected.includes(s.id))),
    })).filter((g) => g.items.length > 0),
  );

  function toggle(id: string, on: boolean): void {
    if (on) onchange(selected.includes(id) ? selected : [...selected, id]);
    else onchange(selected.filter((k) => k !== id));
  }
</script>

<div class="picker" role="group" aria-label="Scorers">
  {#each groups as group (group.category)}
    <div class="group">
      <span class="group__name">{group.label}</span>
      <ul class="group__items">
        {#each group.items as s (s.id)}
          {@const missing = missingFor(s, present)}
          {@const checked = selected.includes(s.id)}
          <li
            class="item"
            class:item--hidden={locked && !checked}
            class:item--missing={checked && missing.length > 0}
          >
            <div class="item__check">
              <Checkbox
                text={s.name}
                {checked}
                onclick={(on: boolean) => toggle(s.id, on)}
                disabled={disabled || locked}
              />
              <StatusPill
                tone={s.type === "llm" ? "live" : "neutral"}
                label={s.type === "llm" ? "judge call" : "local rule"}
              />
            </div>
            <p class="item__desc">
              {s.description}.
              <span class="item__inputs">
                Needs {s.requiredInputs.map((f) => FIELD_LABEL[f]).join(" + ")}{s.optionalInputs
                  .length
                  ? `; uses ${s.optionalInputs.map((f) => FIELD_LABEL[f]).join(", ")}`
                  : ""}.
              </span>
              {#if checked && missing.length}
                <span class="item__warn"
                  >Missing {missing.map((f) => FIELD_LABEL[f]).join(" and ")} — this scorer will report
                  an error.</span
                >
              {/if}
            </p>
          </li>
        {/each}
      </ul>
    </div>
  {/each}
</div>

<style>
  .picker {
    display: grid;
    gap: var(--nl-space-4);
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
    gap: var(--nl-space-3);
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .item {
    display: grid;
    gap: var(--nl-space-1);
    min-width: 0;
  }
  .item--hidden {
    display: none;
  }
  .item__check {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: var(--nl-space-2);
  }
  .item__desc {
    margin: 0;
    max-width: none;
    padding-left: calc(var(--nl-space-5) + var(--nl-space-1));
    color: var(--nl-ink-3);
    font-size: var(--nl-text-xs);
    line-height: var(--nl-leading-normal);
  }
  .item__inputs {
    color: var(--nl-ink-3);
  }
  .item__warn {
    display: block;
    color: var(--nl-warn-ink);
  }
</style>
