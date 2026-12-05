<script lang="ts">
  import type { DashboardAnalyticsSource } from "@nl-types";
  import Notice from "$lib/components/common/Notice.svelte";

  /** Says which store could not be read, so a figure shown as "—" is never mistaken for zero. */
  type Props = { unavailable: readonly DashboardAnalyticsSource[] };
  let { unavailable }: Props = $props();

  const NAMES: Record<DashboardAnalyticsSource, string> = {
    openobserve: "OpenObserve",
    ledger: "the usage ledger",
    evals: "the STT evaluation store",
    langfuse: "Langfuse",
  };
  const names = $derived([...new Set(unavailable)].map((s) => NAMES[s] ?? s));
</script>

{#if names.length > 0}
  <Notice tone="warn" title={`${names.join(" and ")} unavailable — showing partial figures.`}>
    Figures that come from {names.length > 1 ? "them" : "it"} read “—”; everything else is current. The
    page tries again on the next refresh.
  </Notice>
{/if}
