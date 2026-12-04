<script lang="ts">
  import type { DashboardAnalyticsEvalCall, DashboardAnalyticsRange } from "@nl-types";
  import { analytics } from "$lib/api/analytics";
  import SourceLinks from "$lib/components/common/SourceLinks.svelte";
  import { PagedList } from "$lib/state/paged.svelte";
  import { formatRelative } from "$lib/utils/format";
  import DataTable from "./DataTable.svelte";
  import { formatRate } from "./format";
  import SortHeader from "./SortHeader.svelte";
  import { TableSort } from "./sort.svelte";

  /**
   * Evaluated dictations where the two engines disagreed most. No transcript text is ever sent here:
   * the call id, the engine pair and the scores, and a link to the call's Langfuse trace.
   */
  type Props = { range: DashboardAnalyticsRange };
  let { range }: Props = $props();

  // Worst disagreement first; any column header re-sorts on the server.
  const sort = new TableSort("disagreement", "desc");
  const fetchPage = (current: DashboardAnalyticsRange) => (cursor: string | undefined) =>
    analytics.evalCalls(current, { cursor, limit: 10, sort: sort.key, order: sort.order });
  const list = new PagedList<DashboardAnalyticsEvalCall>((cursor) => fetchPage(range)(cursor));
  $effect(() => {
    const current = range;
    void sort.key;
    void sort.order;
    void list.reset(fetchPage(current));
  });
</script>

<DataTable
  {list}
  caption="Evaluated calls"
  noun="calls"
  emptyTitle="No evaluated calls in this window"
  emptyBody="A call is evaluated when a shadow engine ran alongside the primary and both wrote words."
>
  {#snippet head()}
    <tr>
      <th>Call</th>
      <SortHeader {sort} key="engines" label="First engine → background engine" />
      <SortHeader {sort} key="language" label="Language" />
      <SortHeader
        {sort}
        key="disagreement"
        label="Disagreement"
        numeric
        title="Share of words that differ between the two engines' text, against the first engine's"
      />
      <SortHeader
        {sort}
        key="phonetic"
        label="Phonetic"
        numeric
        title="The same, comparing how the words sound, so spelling differences of one word do not count"
      />
      <SortHeader {sort} key="updated" label="Updated" />
      <th>Raw data</th>
    </tr>
  {/snippet}
  {#snippet row(c: DashboardAnalyticsEvalCall)}
    <tr>
      <td class="id" title={c.callId}>{c.callId.slice(0, 13)}…</td>
      <td>{c.primary} → {c.shadow}</td>
      <td>{c.language ?? "—"}</td>
      <td class="num">{formatRate(c.disagreement)}</td>
      <td class="num">{formatRate(c.phoneticDisagreement)}</td>
      <td title={c.updatedAt}>{formatRelative(c.updatedAt)}</td>
      <td><SourceLinks links={c.links} compact={true} /></td>
    </tr>
  {/snippet}
</DataTable>

<style>
  .id {
    font-family: var(--nl-font-mono);
    font-size: var(--nl-text-xs);
  }
</style>
