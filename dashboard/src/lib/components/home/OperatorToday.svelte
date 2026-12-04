<script lang="ts">
  import type { DashboardAnalyticsOverview } from "@nl-types";
  import { onMount } from "svelte";
  import { Button } from "@juspay/svelte-ui-components";
  import OverviewTiles from "$lib/components/analytics/OverviewTiles.svelte";
  import PartialNotice from "$lib/components/analytics/PartialNotice.svelte";
  import { analytics } from "$lib/api/analytics";

  /**
   * Operators only: the server's last 24 hours in four numbers (active people, requests, dictations,
   * errors), each against the 24 hours before, with the way into /analytics. Fails quietly: Home stays
   * useful if the analytics routes cannot answer.
   */
  let data = $state<DashboardAnalyticsOverview | null>(null);
  let loading = $state(true);
  let failed = $state(false);

  onMount(() => {
    analytics
      .overview("24h")
      .then((next) => (data = next))
      .catch(() => (failed = true))
      .finally(() => (loading = false));
  });
</script>

{#if !failed}
  <section class="today" aria-labelledby="home-today">
    <div class="today__head">
      <h2 id="home-today">Server · last 24 hours</h2>
      <Button text="Open analytics" variant="ghost" size="sm" href="/analytics?range=24h" />
    </div>
    {#if data}<PartialNotice unavailable={data.unavailable} />{/if}
    <OverviewTiles {data} {loading} range="24h" compact={true} />
  </section>
{/if}

<style>
  .today {
    display: grid;
    gap: var(--nl-space-3);
  }
  .today__head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--nl-space-3);
  }
  .today__head h2 {
    color: var(--nl-ink-2);
    font-size: var(--nl-text-sm);
    font-weight: var(--nl-weight-semibold);
  }
</style>
