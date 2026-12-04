<script lang="ts">
  import type { DashboardUsageByProvider } from "@nl-types";
  import { Shimmer, Table, type TableColumn, type TableRow } from "@juspay/svelte-ui-components";
  import EmptyPanel from "$lib/components/common/EmptyPanel.svelte";
  import Panel from "$lib/components/common/Panel.svelte";
  import StatusPill from "$lib/components/common/StatusPill.svelte";
  import { formatCount, formatTokens, formatUsd } from "$lib/utils/format";
  import { seriesVar } from "./series";

  /** One row per provider · model in the range; the swatch matches the chart, the key column says who paid. */
  type Props = {
    rows: DashboardUsageByProvider[];
    seriesOf: Record<string, number>;
    loading: boolean;
    rangeLabel: string;
  };
  let { rows, seriesOf, loading, rangeLabel }: Props = $props();

  const sorted = $derived([...rows].sort((a, b) => b.costUsd - a.costUsd));
  const tableRows = $derived<TableRow[]>(
    sorted.map((r) => ({
      provider: r.provider,
      model: r.model ?? "default",
      requests: r.requests,
      tokens: r.tokensIn + r.tokensOut,
      tokensIn: r.tokensIn,
      tokensOut: r.tokensOut,
      cost: r.costUsd,
      ownKey: r.ownKey,
    })),
  );
  const str = (v: unknown): string => (typeof v === "string" ? v : "");
  const num = (v: unknown): number => (typeof v === "number" ? v : 0);
</script>

{#snippet providerCell(row: TableRow)}
  <span class="prov">
    <i class="swatch" style:--c={seriesVar(seriesOf[str(row.provider)] ?? 5)} aria-hidden="true"
    ></i>
    <span class="prov__name">{str(row.provider)}</span>
  </span>
{/snippet}
{#snippet numCell(row: TableRow, key: "requests")}
  <span class="num">{formatCount(num(row[key]))}</span>
{/snippet}
{#snippet requestsCell(row: TableRow)}
  {@render numCell(row, "requests")}
{/snippet}
{#snippet tokensCell(row: TableRow)}
  <span class="num tokens">
    <strong>{formatTokens(num(row.tokens))}</strong>
    {#if num(row.tokens) > 0}
      <span class="tokens__split"
        >{formatTokens(num(row.tokensIn))} in · {formatTokens(num(row.tokensOut))} out</span
      >
    {/if}
  </span>
{/snippet}
{#snippet costCell(row: TableRow)}
  <span class="num">{formatUsd(num(row.cost), true)}</span>
{/snippet}
{#snippet keyCell(row: TableRow)}
  {#if row.ownKey === true}
    <StatusPill tone="ok" label="Own key" detail="not budgeted" />
  {:else}
    <StatusPill tone="neutral" label="House key" />
  {/if}
{/snippet}

<Panel
  title="By provider · model"
  hint={loading
    ? undefined
    : `${rangeLabel} · ${sorted.length} row${sorted.length === 1 ? "" : "s"}`}
  flush={true}
>
  {#if loading && rows.length === 0}
    <div class="skeleton" aria-busy="true"><Shimmer /><Shimmer /><Shimmer /></div>
  {:else if sorted.length === 0}
    <EmptyPanel
      icon="usage"
      title="No calls in this range"
      body="Every provider and model you call appears here with its requests, tokens and cost, and whether it ran on your own key."
    />
  {:else}
    <div class="table">
      <Table
        columns={[
          {
            id: "provider",
            label: "Provider",
            cell: providerCell,
            getSortValue: (r: TableRow) => str(r.provider),
          },
          { id: "model", label: "Model", type: "text" },
          {
            id: "requests",
            label: "Requests",
            align: "right",
            width: "110px",
            cell: requestsCell,
            getSortValue: (r: TableRow) => num(r.requests),
          },
          {
            id: "tokens",
            label: "Tokens",
            align: "right",
            width: "170px",
            cell: tokensCell,
            getSortValue: (r: TableRow) => num(r.tokens),
          },
          {
            id: "cost",
            label: "Cost",
            align: "right",
            width: "110px",
            cell: costCell,
            getSortValue: (r: TableRow) => num(r.cost),
          },
          {
            id: "ownKey",
            label: "Key",
            width: "150px",
            cell: keyCell,
            getSortValue: (r: TableRow) => (r.ownKey === true ? 1 : 0),
          },
        ] satisfies TableColumn[]}
        rows={tableRows}
        sortable={true}
        sortState={{ columnId: "cost", direction: "desc" }}
        caption="Usage by provider and model"
      />
    </div>
  {/if}
</Panel>

<style>
  .table {
    overflow-x: auto;
    --table-border: 0;
    --table-border-radius: 0;
  }
  .prov {
    display: inline-flex;
    align-items: center;
    gap: var(--nl-space-2);
    font-weight: var(--nl-weight-medium);
  }
  .swatch {
    width: 10px;
    height: 10px;
    border-radius: var(--nl-radius-xs);
    background: var(--c);
    flex: none;
  }
  .num {
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
  }
  .tokens {
    display: inline-grid;
    justify-items: end;
    line-height: var(--nl-leading-snug);
  }
  .tokens strong {
    font-weight: var(--nl-weight-medium);
  }
  .tokens__split {
    color: var(--nl-ink-3);
    font-size: var(--nl-text-xs);
  }
  .skeleton {
    display: grid;
    gap: var(--nl-space-4);
    padding: var(--nl-space-2) var(--nl-space-5) var(--nl-space-5);
    --shimmer-height: 14px;
    --shimmer-width: 100%;
    --shimmer-border-radius: var(--nl-radius-xs);
    --shimmer-background: var(--nl-surface-2);
    --shimmer-highlight: var(--nl-surface-3);
    --shimmer-duration: var(--nl-dur-ambient);
  }
</style>
