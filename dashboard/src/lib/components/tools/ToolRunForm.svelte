<script lang="ts">
  import {
    Button,
    Input,
    Select,
    Snippet as CodeSnippet,
    Toggle,
  } from "@juspay/svelte-ui-components";
  import Notice from "$lib/components/common/Notice.svelte";
  import RawJson from "$lib/components/common/RawJson.svelte";
  import StatusPill from "$lib/components/common/StatusPill.svelte";
  import { describeError } from "$lib/api";
  import {
    tools as toolsApi,
    type JsonSchemaNode,
    type ToolDetail,
    type ToolExecuteResult,
  } from "$lib/api/tools";
  import { preferences } from "$lib/state/preferences.svelte";

  /**
   * One control per top-level parameter of the tool's input schema, then a real `POST /api/tools/:name/execute`.
   * The parent re-mounts this with `{#key tool.name}` so a new tool starts from an empty form.
   */
  type Props = {
    tool: ToolDetail;
    onrun?: (args: Record<string, unknown>, result: ToolExecuteResult | null) => void;
  };
  let { tool, onrun }: Props = $props();

  type Kind = "string" | "number" | "boolean" | "enum" | "json";
  type Field = {
    name: string;
    kind: Kind;
    /** An enum whose members are numbers is sent back as numbers. */
    numeric: boolean;
    required: boolean;
    description?: string;
    options: string[];
    defaultValue?: unknown;
    placeholder: string;
  };

  function baseType(node: JsonSchemaNode): string | undefined {
    return Array.isArray(node.type) ? node.type.find((t) => t !== "null") : node.type;
  }

  function kindOf(node: JsonSchemaNode): Kind {
    if (node.enum && node.enum.length > 0) {
      return "enum";
    }
    switch (baseType(node)) {
      case "boolean":
        return "boolean";
      case "number":
      case "integer":
        return "number";
      case "object":
      case "array":
        return "json";
      default:
        return "string";
    }
  }

  function placeholderFor(node: JsonSchemaNode, kind: Kind): string {
    if (node.default !== undefined) {
      return `default ${typeof node.default === "string" ? node.default : JSON.stringify(node.default)}`;
    }
    if (kind === "json") {
      return baseType(node) === "array" ? "[ … ] as JSON" : "{ … } as JSON";
    }
    if (kind === "number") {
      return (
        [
          node.minimum !== undefined ? `≥ ${node.minimum}` : "",
          node.maximum !== undefined ? `≤ ${node.maximum}` : "",
        ]
          .filter(Boolean)
          .join(", ") || "a number"
      );
    }
    if (node.format) {
      return node.format;
    }
    return "";
  }

  function fieldsFor(schema: JsonSchemaNode | undefined): Field[] {
    const required = schema?.required ?? [];
    return Object.entries(schema?.properties ?? {}).map(([name, node]) => {
      const kind = kindOf(node);
      const type = baseType(node);
      return {
        name,
        kind,
        numeric: type === "number" || type === "integer",
        required: required.includes(name),
        description: node.description,
        options: kind === "enum" ? (node.enum ?? []).map((v) => String(v)) : [],
        defaultValue: node.default,
        placeholder: placeholderFor(node, kind),
      };
    });
  }

  const fields = $derived(fieldsFor(tool.inputSchema));

  let text = $state<Record<string, string>>({});
  let flags = $state<Record<string, boolean>>({});
  let running = $state(false);
  let error = $state<string | null>(null);
  let result = $state<ToolExecuteResult | null>(null);

  function setText(name: string, value: string): void {
    text = { ...text, [name]: value };
  }

  type Built = { args: Record<string, unknown>; problems: string[] };

  /** The request body as typed so far, and what still stops it from being sent. */
  const built = $derived.by<Built>(() => {
    const args: Record<string, unknown> = {};
    const problems: string[] = [];
    for (const f of fields) {
      if (f.kind === "boolean") {
        const on = flags[f.name];
        if (on !== undefined) {
          args[f.name] = on;
        } else if (f.required) {
          args[f.name] = typeof f.defaultValue === "boolean" ? f.defaultValue : false;
        }
        continue;
      }
      const raw = (text[f.name] ?? "").trim();
      if (!raw) {
        if (f.required) {
          problems.push(`${f.name} is required`);
        }
        continue;
      }
      if (f.kind === "number" || (f.kind === "enum" && f.numeric)) {
        const n = Number(raw);
        if (Number.isFinite(n)) {
          args[f.name] = n;
        } else {
          problems.push(`${f.name} must be a number`);
        }
      } else if (f.kind === "json") {
        try {
          args[f.name] = JSON.parse(raw);
        } catch {
          problems.push(`${f.name} must be valid JSON`);
        }
      } else {
        args[f.name] = raw;
      }
    }
    return { args, problems };
  });

  const canRun = $derived(!running && built.problems.length === 0);

  async function run(): Promise<void> {
    if (!canRun) {
      return;
    }
    running = true;
    error = null;
    result = null;
    const args = built.args;
    try {
      result = await toolsApi.execute(tool.name, args);
    } catch (e) {
      error = describeError(e);
    } finally {
      running = false;
      onrun?.(args, result);
    }
  }

  function pretty(value: unknown): string {
    if (typeof value === "string") {
      return value;
    }
    try {
      return JSON.stringify(value, null, 2) ?? "undefined";
    } catch {
      return String(value);
    }
  }
</script>

<form
  class="run"
  onsubmit={(e) => {
    e.preventDefault();
    void run();
  }}
>
  {#if fields.length === 0}
    <p class="run__none">This tool takes no parameters.</p>
  {/if}

  {#each fields as f (f.name)}
    <div class="field">
      {#if f.kind === "boolean"}
        <Toggle
          checked={flags[f.name] ?? (typeof f.defaultValue === "boolean" ? f.defaultValue : false)}
          text={f.required ? `${f.name} *` : f.name}
          inputRole="switch"
          onclick={(on: boolean) => (flags = { ...flags, [f.name]: on })}
        />
      {:else if f.kind === "enum"}
        <span class="field__label" id="label-{f.name}"
          >{f.name}{#if f.required}<span class="field__req" aria-hidden="true"> *</span>{/if}</span
        >
        <Select
          items={f.options.map((o) => ({ id: o, label: o }))}
          value={text[f.name] ? [text[f.name] ?? ""] : []}
          onchange={(v: string[]) => setText(f.name, v[0] ?? "")}
          onclear={() => setText(f.name, "")}
          clearable={!f.required}
          placeholder={f.placeholder || "Choose"}
          ariaLabelledby="label-{f.name}"
        />
      {:else if f.kind === "json"}
        <Input
          label={f.name}
          required={f.required}
          value={text[f.name] ?? ""}
          placeholder={f.placeholder}
          useTextArea={true}
          rows={3}
          autoResize={true}
          maxRows={10}
          maxLength={50000}
          spellcheck={false}
          oninput={(v: string) => setText(f.name, v)}
        />
      {:else}
        <Input
          label={f.name}
          required={f.required}
          value={text[f.name] ?? ""}
          placeholder={f.placeholder}
          inputMode={f.kind === "number" ? "decimal" : undefined}
          maxLength={50000}
          oninput={(v: string) => setText(f.name, v)}
        />
      {/if}
      {#if f.description}<span class="field__hint">{f.description}</span>{/if}
    </div>
  {/each}

  <div class="run__actions">
    <Button
      text={running ? "Running…" : "Run"}
      type="submit"
      size="sm"
      disabled={!canRun}
      loading={running}
      ariaLabel={`Run ${tool.name}`}
    />
    {#if built.problems.length > 0 && !running}
      <span class="run__problem">{built.problems[0]}</span>
    {/if}
  </div>
</form>

{#if error}
  <Notice tone="err" title="The request failed.">{error}</Notice>
{/if}

{#if result}
  {#if result.success}
    <div class="result">
      <div class="result__head">
        <StatusPill tone="ok" label="Ran" detail={`${Math.round(result.duration)} ms`} />
        <span class="result__note">Result as the server returned it.</span>
      </div>
      <CodeSnippet text={pretty(result.data)} prompt="" multiline={true} />
    </div>
  {:else}
    <Notice tone="err" title="Run failed.">
      {result.error ?? "The tool returned no result."}
      <span class="result__dur">· {Math.round(result.duration)} ms</span>
    </Notice>
  {/if}
  {#if preferences.developerMode}
    <RawJson label="execute response" value={result} />
  {/if}
{/if}

<style>
  .run {
    display: grid;
    gap: var(--nl-space-4);
    --input-width: 100%;
    --input-container-width: 100%;
    --input-margin: 0;
    --input-container-margin: 0;
    --select-width: 100%;
  }
  .run__none {
    color: var(--nl-ink-3);
    font-size: var(--nl-text-sm);
  }
  .field {
    display: grid;
    gap: var(--nl-space-2);
    min-width: 0;
  }
  .field__label {
    color: var(--nl-ink-2);
    font-size: var(--nl-text-xs);
    font-weight: var(--nl-weight-medium);
  }
  .field__req {
    color: var(--nl-err);
  }
  .field__hint {
    color: var(--nl-ink-3);
    font-size: var(--nl-text-xs);
  }
  .run__actions {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: var(--nl-space-3);
  }
  .run__problem {
    color: var(--nl-ink-3);
    font-size: var(--nl-text-xs);
  }
  .result {
    display: grid;
    gap: var(--nl-space-2);
    min-width: 0;
    --snippet-code-max-height: 360px;
  }
  .result__head {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: var(--nl-space-2);
  }
  .result__note {
    color: var(--nl-ink-3);
    font-size: var(--nl-text-xs);
  }
  .result__dur {
    color: var(--nl-ink-3);
    white-space: nowrap;
  }
</style>
