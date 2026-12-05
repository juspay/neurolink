<script lang="ts">
  import type { DashboardAnalyticsErrorGroup, DashboardAnalyticsRange } from "@nl-types";
  import { analytics } from "$lib/api/analytics";
  import SourceLinks from "$lib/components/common/SourceLinks.svelte";
  import StatusPill from "$lib/components/common/StatusPill.svelte";
  import { PagedList } from "$lib/state/paged.svelte";
  import { formatCount, formatRelative } from "$lib/utils/format";
  import DataTable from "./DataTable.svelte";
  import SortHeader from "./SortHeader.svelte";
  import { TableSort } from "./sort.svelte";

  /** What went wrong, grouped (route and status, app event type, app log area), most frequent first. */
  type Props = { range: DashboardAnalyticsRange };
  let { range }: Props = $props();

  const KIND: Record<DashboardAnalyticsErrorGroup["kind"], string> = {
    http: "Server",
    app_event: "App event",
    app_log: "App log",
  };

  // Most frequent first; any column header re-sorts on the server.
  const sort = new TableSort("count", "desc");
  const fetchPage = (current: DashboardAnalyticsRange) => (cursor: string | undefined) =>
    analytics.errorGroups(current, { cursor, limit: 10, sort: sort.key, order: sort.order });
  const list = new PagedList<DashboardAnalyticsErrorGroup>((cursor) => fetchPage(range)(cursor));
  $effect(() => {
    const current = range;
    void sort.key;
    void sort.order;
    void list.reset(fetchPage(current));
  });
</script>

<DataTable
  {list}
  caption="Error groups"
  noun="groups"
  emptyTitle="No errors in this window"
  emptyBody="Server failures (5xx, 429), app error events and app error logs are grouped here."
>
  {#snippet head()}
    <tr>
      <SortHeader {sort} key="title" label="Error" />
      <SortHeader {sort} key="kind" label="Kind" />
      <SortHeader {sort} key="count" label="Count" numeric />
      <SortHeader
        {sort}
        key="users"
        label="Users"
        numeric
        title="People who hit it at least once"
      />
      <SortHeader {sort} key="firstSeen" label="First seen" />
      <SortHeader {sort} key="lastSeen" label="Last seen" />
      <th>Raw data</th>
    </tr>
  {/snippet}
  {#snippet row(g: DashboardAnalyticsErrorGroup)}
    <tr>
      <td class="title">{g.title}</td>
      <td><StatusPill tone={g.kind === "http" ? "err" : "warn"} label={KIND[g.kind]} /></td>
      <td class="num">{formatCount(g.count)}</td>
      <td class="num">{formatCount(g.affectedUsers)}</td>
      <td title={g.firstSeen ?? ""}>{g.firstSeen ? formatRelative(g.firstSeen) : "—"}</td>
      <td title={g.lastSeen ?? ""}>{g.lastSeen ? formatRelative(g.lastSeen) : "—"}</td>
      <td><SourceLinks links={g.links} compact={true} /></td>
    </tr>
  {/snippet}
</DataTable>

<style>
  .title {
    font-family: var(--nl-font-mono);
    font-size: var(--nl-text-xs);
  }
</style>
