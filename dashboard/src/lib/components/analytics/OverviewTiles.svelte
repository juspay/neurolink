<script lang="ts">
  import type { DashboardAnalyticsOverview, DashboardAnalyticsRange } from "@nl-types";
  import { formatCount } from "$lib/utils/format";
  import KpiGrid from "./KpiGrid.svelte";
  import KpiTile from "./KpiTile.svelte";
  import {
    formatMetricCount,
    formatMetricUsd,
    formatRate,
    linkMatching,
    previousLabel,
  } from "./format";

  /** The headline numbers: people, dictation, meetings, errors, apps, transcriptions, requests and cost, against the period before. */
  type Props = {
    data: DashboardAnalyticsOverview | null;
    loading: boolean;
    range: DashboardAnalyticsRange;
    compact?: boolean;
  };
  let { data, loading, range, compact = false }: Props = $props();

  const vs = $derived(previousLabel(range));
  const topKinds = $derived(
    (data?.requestsByKind ?? [])
      .slice(0, 2)
      .map(
        (kind) =>
          `${(kind.label.split(" (")[0] ?? kind.label).toLowerCase()} ${formatCount(kind.count)}`,
      )
      .join(" · ") || vs,
  );
</script>

<KpiGrid loading={loading && !data} count={compact ? 4 : 8}>
  {#if data}
    <KpiTile
      title="Active today"
      value={formatMetricCount(data.users.dau)}
      metric={data.users.dau}
      subtitle={`${formatMetricCount(data.users.wau)} this week · ${formatMetricCount(data.users.mau)} this month · ${formatMetricCount(data.users.new)} new`}
      hint="People with an account who used the app, the dashboard or the API that day (UTC). The monitor and the shared API key are not counted."
    />
    <KpiTile
      title="Dictations"
      value={formatMetricCount(data.dictations)}
      metric={data.dictations}
      subtitle={vs}
      hint="Times someone pressed the dictation shortcut in Vaani, as the app reports it."
      link={linkMatching(data.links, /^Dictations/)}
    />
    <KpiTile
      title="Meetings"
      value={formatMetricCount(data.meetings)}
      metric={data.meetings}
      subtitle={vs}
      hint="Meetings Vaani started taking notes or captions for."
    />
    <KpiTile
      title="Errors"
      value={formatMetricCount(data.errors)}
      metric={data.errors}
      lowerIsBetter={true}
      subtitle={`${formatRate(data.errorRate.value)} of API requests failed`}
      hint="Server failures (5xx) and refusals for load (429), plus app events and app log lines that report an error."
      link={linkMatching(data.links, /^Errors/)}
    />
    {#if !compact}
      <KpiTile
        title="Signed-in apps"
        value={formatCount(data.apps.signedIn)}
        subtitle={`${formatCount(data.apps.devices)} device${data.apps.devices === 1 ? "" : "s"} · ${formatCount(data.users.total)} people have signed in, ever`}
        hint="App sign-ins that are still valid (not signed out or expired)."
      />
      <KpiTile
        title="Server transcriptions"
        value={formatMetricCount(data.transcriptions)}
        metric={data.transcriptions}
        subtitle={vs}
        hint="Audio the server turned into text: each live dictation stream, each uploaded recording and each meeting chunk. The monitor's test recordings are not counted."
        link={linkMatching(data.links, /^Transcriptions/)}
      />
      <KpiTile
        title="API requests"
        value={formatMetricCount(data.requests)}
        metric={data.requests}
        subtitle={topKinds}
        hint="Calls to the server's API, mostly app overhead (sign-in, event uploads). Live dictation streams are not in it, so this is not usage."
        link={linkMatching(data.links, /^Requests/)}
      />
      <KpiTile
        title="Cost"
        value={formatMetricUsd(data.costUsd)}
        metric={data.costUsd}
        lowerIsBetter={true}
        subtitle="house and own keys, from the ledger"
        hint="Provider spend recorded in the ledger. Claude formatting runs on the subscription proxy and speech runs on our own engines, so neither costs anything here."
      />
    {/if}
  {/if}
</KpiGrid>
