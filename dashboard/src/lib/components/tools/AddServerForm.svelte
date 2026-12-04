<script lang="ts">
  import { Button, Input, Select } from "@juspay/svelte-ui-components";
  import Notice from "$lib/components/common/Notice.svelte";
  import ShowAsCode from "$lib/components/common/ShowAsCode.svelte";
  import { describeError } from "$lib/api";
  import { mcp as mcpApi, type McpRegisterInput, type McpTransport } from "$lib/api/tools";
  import { session } from "$lib/state/session.svelte";

  /**
   * Register an MCP server with `POST /api/mcp/servers`. Shown to operators only (the servers are shared by
   * everyone on this server); `stdio` only when the server allows it, because it runs a command on the host.
   */
  type Props = { onadded: (name: string) => Promise<void> | void; oncancel: () => void };
  let { onadded, oncancel }: Props = $props();

  let name = $state("");
  let transport = $state<string[]>(["http"]);
  let url = $state("");
  let command = $state("");
  let args = $state("");
  let saving = $state(false);
  let error = $state<string | null>(null);

  const stdioAllowed = $derived(session.info?.server.stdioMcpAllowed === true);
  const transportItems = $derived([
    { id: "http", label: "HTTP (Streamable HTTP)" },
    { id: "sse", label: "SSE" },
    { id: "websocket", label: "WebSocket" },
    ...(stdioAllowed ? [{ id: "stdio", label: "stdio · operator only" }] : []),
  ]);

  const chosen = $derived<McpTransport>((transport[0] as McpTransport | undefined) ?? "http");
  const isStdio = $derived(chosen === "stdio");
  const urlOk = $derived(/^(https?|wss?):\/\/\S+$/i.test(url.trim()));
  const valid = $derived(
    name.trim().length > 0 &&
      !/\s/.test(name.trim()) &&
      (isStdio ? command.trim().length > 0 : urlOk),
  );

  function splitArgs(value: string): string[] {
    return value.split(/\s+/).filter(Boolean);
  }

  const input = $derived<McpRegisterInput>(
    isStdio
      ? { name: name.trim(), transport: "stdio", command: command.trim(), args: splitArgs(args) }
      : { name: name.trim(), transport: chosen, url: url.trim() },
  );

  async function submit(): Promise<void> {
    if (!valid || saving) {
      return;
    }
    saving = true;
    error = null;
    try {
      await mcpApi.register(input);
      const added = input.name;
      name = "";
      url = "";
      command = "";
      args = "";
      await onadded(added);
    } catch (e) {
      error = describeError(e);
    } finally {
      saving = false;
    }
  }

  const sdkCode = $derived.by(() => {
    const id = input.name || "my-server";
    const config = isStdio
      ? {
          transport: "stdio",
          command: input.command || "npx",
          args: input.args?.length ? input.args : ["-y", "some-mcp-server"],
        }
      : { transport: chosen, url: input.url || "https://example.com/mcp" };
    return `import { NeuroLink } from "@juspay/neurolink";\n\nconst neurolink = new NeuroLink();\nawait neurolink.addExternalMCPServer(${JSON.stringify(id)}, ${JSON.stringify(config, null, 2)});`;
  });
  const cliCode = $derived(
    isStdio
      ? `neurolink mcp add ${input.name || "my-server"} ${input.command || "npx"} --transport stdio${input.args?.length ? ` --args ${JSON.stringify(input.args.join(" "))}` : ""}`
      : undefined,
  );
</script>

<form
  class="add"
  onsubmit={(e) => {
    e.preventDefault();
    void submit();
  }}
>
  <p class="add__lead">
    The server connects straight away and its tools join the list for chat and agents. Remote
    servers must use TLS unless they are on a private network.
  </p>

  {#if error}
    <Notice tone="err" title="The server wasn't added.">{error}</Notice>
  {/if}

  <div class="add__grid">
    <div class="field field--name">
      <Input
        label="Name"
        required={true}
        bind:value={name}
        placeholder="e.g. acme-docs"
        maxLength={64}
        infoMessage="Letters, digits, dashes — it becomes the tool source."
      />
    </div>
    <div class="field field--transport">
      <span class="field__label" id="add-transport-label">Transport</span>
      <Select items={transportItems} bind:value={transport} ariaLabelledby="add-transport-label" />
      {#if !stdioAllowed}
        <span class="field__hint"
          >stdio servers run a command on the host, so only operators can add them.</span
        >
      {:else if isStdio}
        <span class="field__hint field__hint--warn"
          >Runs a process on the NeuroLink host as the server user.</span
        >
      {/if}
    </div>

    {#if isStdio}
      <div class="field field--wide">
        <Input
          label="Command"
          required={true}
          bind:value={command}
          placeholder="npx"
          maxLength={400}
          spellcheck={false}
        />
      </div>
      <div class="field field--wide">
        <Input
          label="Arguments"
          bind:value={args}
          placeholder="-y mcp-atlassian"
          maxLength={2000}
          spellcheck={false}
          infoMessage="Space-separated."
        />
      </div>
    {:else}
      <div class="field field--wide">
        <Input
          label="URL"
          required={true}
          bind:value={url}
          placeholder={chosen === "websocket" ? "wss://host/mcp" : "https://host/mcp"}
          dataType="url"
          maxLength={2000}
          spellcheck={false}
          forceError={url.trim().length > 0 && !urlOk}
          onErrorMessage="Needs an https://, http://, wss:// or ws:// URL."
        />
      </div>
    {/if}
  </div>

  <div class="add__actions">
    <Button
      text="Add server"
      type="submit"
      size="sm"
      disabled={!valid || saving}
      loading={saving}
    />
    <Button text="Cancel" variant="ghost" size="sm" onclick={oncancel} />
    <ShowAsCode sdk={sdkCode} cli={cliCode} />
  </div>
</form>

<style>
  .add {
    display: grid;
    gap: var(--nl-space-4);
    --input-width: 100%;
    --input-container-width: 100%;
    --input-margin: 0;
    --input-container-margin: 0;
    --select-width: 100%;
  }
  .add__lead {
    color: var(--nl-ink-2);
    font-size: var(--nl-text-sm);
  }
  .add__grid {
    display: grid;
    grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
    gap: var(--nl-space-4);
    align-items: start;
  }
  .field {
    display: grid;
    gap: var(--nl-space-1);
    min-width: 0;
  }
  .field--wide {
    grid-column: 1 / -1;
  }
  .field__label {
    color: var(--nl-ink-2);
    font-size: var(--nl-text-xs);
    font-weight: var(--nl-weight-medium);
  }
  .field__hint {
    color: var(--nl-ink-3);
    font-size: var(--nl-text-xs);
  }
  .field__hint--warn {
    color: var(--nl-warn-ink);
  }
  .add__actions {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: var(--nl-space-2);
  }
  @media (max-width: 640px) {
    .add__grid {
      grid-template-columns: minmax(0, 1fr);
    }
  }
</style>
