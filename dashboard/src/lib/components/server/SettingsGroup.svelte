<script lang="ts">
  import type { DashboardServerSetting } from "@nl-types";
  import type { Snippet } from "svelte";
  import Panel from "$lib/components/common/Panel.svelte";
  import SettingControl from "./SettingControl.svelte";
  import SettingRow from "./SettingRow.svelte";

  /** A page section of plain settings: each one's row with its control; read-only ones show set or not set. */
  type Props = {
    title: string;
    hint?: string;
    settings: DashboardServerSetting[];
    busy: boolean;
    onsave: (key: string, value: string) => void;
    onreset: (key: string) => void;
    /** Shown above the rows (a status summary). */
    intro?: Snippet;
  };
  let { title, hint, settings, busy, onsave, onreset, intro }: Props = $props();
</script>

<Panel {title} {hint}>
  {#if intro}<div class="intro">{@render intro()}</div>{/if}
  {#each settings as setting (setting.key)}
    <SettingRow {setting} {busy} {onreset}>
      {#if setting.class !== "read-only"}
        <SettingControl {setting} {busy} {onsave} />
      {/if}
    </SettingRow>
  {/each}
</Panel>

<style>
  .intro {
    padding-bottom: var(--nl-space-4);
    margin-bottom: var(--nl-space-4);
    border-bottom: 1px solid var(--nl-line);
  }
</style>
