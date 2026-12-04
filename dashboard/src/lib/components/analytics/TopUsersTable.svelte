<script lang="ts">
  import type { DashboardAnalyticsRange, DashboardAnalyticsTopUser } from "@nl-types";
  import { analytics } from "$lib/api/analytics";
  import SourceLinks from "$lib/components/common/SourceLinks.svelte";
  import { PagedList } from "$lib/state/paged.svelte";
  import { formatCount, formatRelative, formatUsd } from "$lib/utils/format";
  import DataTable from "./DataTable.svelte";
  import { formatMinutes } from "./format";
  import SortHeader from "./SortHeader.svelte";
  import { TableSort } from "./sort.svelte";

  /** Who uses the server in the window: most active first, sortable by any column. */
  type Props = { range: DashboardAnalyticsRange };
  let { range }: Props = $props();

  // Most active first (API requests + dictations); any column header re-sorts on the server.
  const sort = new TableSort("activity", "desc");
  const fetchPage = (current: DashboardAnalyticsRange) => (cursor: string | undefined) =>
    analytics.topUsers(current, { cursor, limit: 10, sort: sort.key, order: sort.order });
  const list = new PagedList<DashboardAnalyticsTopUser>((cursor) => fetchPage(range)(cursor));
  $effect(() => {
    const current = range;
    void sort.key;
    void sort.order;
    void list.reset(fetchPage(current));
  });
</script>

<DataTable
  {list}
  caption="Most active users"
  noun="users"
  emptyTitle="Nobody was active in this window"
  emptyBody="People appear here once they make a request or dictate through this server."
>
  {#snippet head()}
    <tr>
      <SortHeader {sort} key="name" label="User" />
      <SortHeader
        {sort}
        key="requests"
        label="API requests"
        numeric
        title="Calls to the server's API, mostly app overhead such as sign-in and event uploads"
      />
      <SortHeader
        {sort}
        key="dictations"
        label="Dictations"
        numeric
        title="Times they pressed the dictation shortcut in Vaani"
      />
      <SortHeader
        {sort}
        key="audio"
        label="Audio"
        numeric
        title="Audio Vaani recorded for them: dictations and meetings, as the app reports them"
      />
      <SortHeader {sort} key="cost" label="Cost" numeric title="Provider spend in the ledger" />
      <SortHeader
        {sort}
        key="errors"
        label="Errors"
        numeric
        title="Server failures on their requests plus app events that report an error"
      />
      <SortHeader
        {sort}
        key="lastActive"
        label="Last active"
        title="The latest of their requests, app events, sign-ins and ledger entries"
      />
      <SortHeader
        {sort}
        key="version"
        label="App version"
        title="The app version of their newest event in this window, else the newest they ever sent"
      />
      <th>Raw data</th>
    </tr>
  {/snippet}
  {#snippet row(u: DashboardAnalyticsTopUser)}
    <tr>
      <td>
        <a href="/admin/users/{encodeURIComponent(u.userId)}">{u.name || u.email || u.userId}</a>
        {#if u.name && u.email}<span class="sub">{u.email}</span>{/if}
      </td>
      <td class="num">{formatCount(u.requests)}</td>
      <td class="num">{formatCount(u.dictations)}</td>
      <td class="num">{formatMinutes(u.audioMinutes)}</td>
      <td class="num">{formatUsd(u.costUsd, true)}</td>
      <td class="num">{formatCount(u.errors)}</td>
      <td title={u.lastActive ?? ""}>{u.lastActive ? formatRelative(u.lastActive) : "—"}</td>
      <td>{u.appVersion ?? "—"}</td>
      <td><SourceLinks links={u.links} compact={true} /></td>
    </tr>
  {/snippet}
</DataTable>
