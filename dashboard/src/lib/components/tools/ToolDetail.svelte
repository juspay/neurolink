<script lang="ts">
  import { onMount } from "svelte";
  import { KeyValue, Shimmer } from "@juspay/svelte-ui-components";
  import AppIcon from "$lib/components/common/AppIcon.svelte";
  import Notice from "$lib/components/common/Notice.svelte";
  import RawJson from "$lib/components/common/RawJson.svelte";
  import ShowAsCode from "$lib/components/common/ShowAsCode.svelte";
  import StatusPill from "$lib/components/common/StatusPill.svelte";
  import ToolRunForm from "./ToolRunForm.svelte";
  import { describeError } from "$lib/api";
  import {
    tools as toolsApi,
    type JsonSchemaNode,
    type ToolDetail as ToolDetailData,
    type ToolExecuteResult,
  } from "$lib/api/tools";
  import { preferences } from "$lib/state/preferences.svelte";
  import { session } from "$lib/state/session.svelte";

  /**
   * One tool: what it does, what it takes, a form that really runs it, and the same call as code.
   * `initial` is the row the list already holds; the full schema is fetched when the row came without one.
   */
  type Props = { name: string; initial?: ToolDetailData; onclose: () => void };
  let { name, initial, onclose }: Props = $props();

  // The parent re-mounts this component with {#key name}, so the seed row is read once by design.
  // svelte-ignore state_referenced_locally
  let tool = $state<ToolDetailData | null>(initial ?? null);
  let loading = $state(false);
  let error = $state<string | null>(null);
  // The server runs a tool directly only for operators; everyone else still reaches tools through chats and agents.
  const canRun = $derived(session.user?.operator === true);
  let lastArgs = $state<Record<string, unknown> | null>(null);
  let heading = $state<HTMLElement | null>(null);

  async function load(): Promise<void> {
    loading = true;
    error = null;
    try {
      tool = await toolsApi.get(name);
    } catch (e) {
      error = describeError(e);
    } finally {
      loading = false;
    }
  }

  onMount(() => {
    heading?.focus();
    if (!tool?.inputSchema) {
      void load();
    }
  });

  function typeLabel(node: JsonSchemaNode): string {
    const t = Array.isArray(node.type)
      ? node.type.filter((x) => x !== "null").join(" | ")
      : node.type;
    if (node.enum && node.enum.length > 0) {
      return `one of ${node.enum.map((v) => JSON.stringify(v)).join(", ")}`;
    }
    if (t === "array" && node.items) {
      return `array of ${typeLabel(node.items)}`;
    }
    return t ?? "any";
  }

  const params = $derived.by(() => {
    const schema = tool?.inputSchema;
    const required = schema?.required ?? [];
    return Object.entries(schema?.properties ?? {}).map(([key, node]) => ({
      label: key,
      value: [
        typeLabel(node),
        required.includes(key) ? "required" : "optional",
        node.default !== undefined ? `default ${JSON.stringify(node.default)}` : "",
      ]
        .filter(Boolean)
        .join(" · "),
    }));
  });

  const source = $derived(tool?.source ?? initial?.source ?? "built-in");
  const isBuiltIn = $derived(source === "built-in");

  /** Example arguments for the code view: what was last run, else every required parameter with a placeholder. */
  const exampleArgs = $derived.by<Record<string, unknown>>(() => {
    if (lastArgs) {
      return lastArgs;
    }
    const out: Record<string, unknown> = {};
    for (const key of tool?.inputSchema?.required ?? []) {
      out[key] = "…";
    }
    return out;
  });

  const sdkCode = $derived(
    `import { NeuroLink } from "@juspay/neurolink";\n\nconst neurolink = new NeuroLink();\nconst result = await neurolink.executeTool(${JSON.stringify(name)}, ${JSON.stringify(exampleArgs, null, 2)});\nprocess.stdout.write(JSON.stringify(result, null, 2));`,
  );
  const cliCode = $derived(
    isBuiltIn
      ? undefined
      : `neurolink mcp exec ${source} ${name} --params '${JSON.stringify(exampleArgs)}'`,
  );

  function onrun(args: Record<string, unknown>, _result: ToolExecuteResult | null): void {
    lastArgs = args;
  }
</script>

<section class="detail">
  <header class="detail__head">
    <div class="detail__title">
      <h2 class="detail__name" tabindex="-1" bind:this={heading}>{name}</h2>
      <StatusPill tone={isBuiltIn ? "neutral" : "live"} label={isBuiltIn ? "Built-in" : source} />
    </div>
    <button class="detail__close" type="button" onclick={onclose} aria-label="Close tool details"
      ><AppIcon name="x" size={16} /></button
    >
  </header>

  {#if tool?.description}
    <p class="detail__desc">{tool.description}</p>
  {/if}

  {#if error}
    <Notice tone="err" title="Couldn't load this tool.">{error}</Notice>
  {:else if loading && !tool?.inputSchema}
    <div class="skeleton" aria-busy="true">
      <Shimmer /><Shimmer /><Shimmer />
    </div>
  {:else}
    <div class="block">
      <h3 class="block__title">Parameters</h3>
      {#if params.length}
        <KeyValue items={params} columns={1} layout="horizontal" size="sm" />
      {:else}
        <p class="muted">None — run it as is.</p>
      {/if}
    </div>

    <div class="block">
      <h3 class="block__title">Run</h3>
      {#if !canRun}
        <p class="muted">
          Only an operator can run a tool directly. Tools still run inside chats and agents.
        </p>
      {:else if tool}
        {#key tool.name}
          <ToolRunForm {tool} {onrun} />
        {/key}
      {/if}
    </div>
  {/if}

  <div class="block block--code">
    <ShowAsCode sdk={sdkCode} cli={cliCode} />
  </div>

  {#if preferences.developerMode && tool}
    <RawJson label="tool" value={tool} />
  {/if}
</section>

<style>
  .detail {
    display: grid;
    gap: var(--nl-space-5);
    align-content: start;
    min-width: 0;
  }
  .detail__head {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: var(--nl-space-3);
  }
  .detail__title {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: var(--nl-space-2);
    min-width: 0;
  }
  .detail__name {
    font-family: var(--nl-font-mono);
    font-size: var(--nl-text-md);
    letter-spacing: 0;
    overflow-wrap: anywhere;
  }
  .detail__name:focus-visible {
    outline-offset: 4px;
  }
  .detail__close {
    display: grid;
    place-items: center;
    flex: none;
    width: 28px;
    height: 28px;
    border: 0;
    border-radius: var(--nl-radius-sm);
    background: transparent;
    color: var(--nl-ink-2);
  }
  .detail__close:hover {
    background: var(--nl-surface-2);
    color: var(--nl-ink);
  }
  .detail__desc {
    color: var(--nl-ink-2);
    font-size: var(--nl-text-sm);
  }
  .block {
    display: grid;
    gap: var(--nl-space-3);
    padding-top: var(--nl-space-4);
    border-top: 1px solid var(--nl-line);
    min-width: 0;
    --keyvalue-value-font-family: var(--nl-font-mono);
    --keyvalue-value-size: var(--nl-text-xs);
    --keyvalue-label-size: var(--nl-text-sm);
    --keyvalue-label-width: 40%;
    --keyvalue-row-gap: var(--nl-space-2);
  }
  .block--code {
    justify-items: start;
  }
  .block__title {
    color: var(--nl-ink-2);
    font-size: var(--nl-text-xs);
    font-weight: var(--nl-weight-medium);
    letter-spacing: var(--nl-tracking-caps);
    text-transform: uppercase;
  }
  .muted {
    color: var(--nl-ink-3);
    font-size: var(--nl-text-sm);
  }
  .skeleton {
    display: grid;
    gap: var(--nl-space-3);
    --shimmer-height: 14px;
    --shimmer-width: 100%;
    --shimmer-border-radius: var(--nl-radius-xs);
    --shimmer-background: var(--nl-surface-2);
    --shimmer-highlight: var(--nl-surface-3);
    --shimmer-duration: var(--nl-dur-ambient);
  }
</style>
