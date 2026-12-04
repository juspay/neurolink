<script lang="ts">
  import {
    ChatMessage,
    ChatMessageList,
    ToolCallLog,
    type ChatMessageData,
    type ToolCallChip,
  } from "@juspay/svelte-ui-components";
  import EmptyPanel from "$lib/components/common/EmptyPanel.svelte";
  import type { MemoryMessage } from "$lib/api/memory";
  import { formatRelative } from "$lib/utils/format";

  /**
   * A stored conversation, rendered with the library's chat primitives: user turns as the sender, assistant turns
   * as the responder (Markdown), and each run of tool calls/results as one row of ToolCallLog chips, paired by
   * `toolCallId` (adjacency does not imply pairing when a step ran tools in parallel).
   */
  type Props = { messages: MemoryMessage[] };
  let { messages }: Props = $props();

  type Meta = { label: string; model?: string; when?: string };
  type Built = {
    items: ChatMessageData[];
    chips: Record<string, ToolCallChip[]>;
    meta: Record<string, Meta>;
  };

  const TOOL_ROLE = "tool";

  function trim(text: string, max = 800): string {
    return text.length > max ? `${text.slice(0, max)}…` : text;
  }
  function pretty(value: unknown): string {
    try {
      return trim(JSON.stringify(value, null, 2) ?? "");
    } catch {
      return trim(String(value));
    }
  }
  function modelOf(m: MemoryMessage): string | undefined {
    const provider = typeof m.metadata?.provider === "string" ? m.metadata.provider : "";
    const model =
      typeof m.metadata?.model === "string"
        ? m.metadata.model
        : typeof m.metadata?.modelUsed === "string"
          ? m.metadata.modelUsed
          : "";
    const joined = [provider, model].filter(Boolean).join(" · ");
    return joined || undefined;
  }

  const built = $derived.by<Built>(() => {
    const items: ChatMessageData[] = [];
    const chips: Record<string, ToolCallChip[]> = {};
    const meta: Record<string, Meta> = {};
    let groupId: string | null = null;
    let byCall: Record<string, ToolCallChip> = {};

    for (const m of messages) {
      if (m.role === "tool_call" || m.role === "tool_result") {
        if (groupId === null) {
          groupId = `tools-${m.id}`;
          byCall = {};
          chips[groupId] = [];
          items.push({ id: groupId, role: TOOL_ROLE, content: "" });
        }
        const list = chips[groupId] ?? [];
        const label = m.tool ?? "tool";
        if (m.role === "tool_call") {
          const chip: ToolCallChip = {
            label,
            mono: true,
            state: "running",
            detail: m.args ? pretty(m.args) : undefined,
          };
          list.push(chip);
          if (m.toolCallId) {
            byCall[m.toolCallId] = chip;
          }
        } else {
          const failed = m.result?.success === false || Boolean(m.result?.error);
          const body = m.result?.error ?? m.content;
          const chip =
            (m.toolCallId ? byCall[m.toolCallId] : undefined) ??
            [...list].reverse().find((c) => c.label === label && c.state === "running");
          if (chip) {
            chip.state = failed ? "error" : "done";
            chip.detail = [chip.detail, body ? `→ ${trim(body)}` : ""].filter(Boolean).join("\n\n");
          } else {
            list.push({
              label,
              mono: true,
              state: failed ? "error" : "done",
              detail: body ? trim(body) : undefined,
            });
          }
        }
        continue;
      }

      groupId = null;
      const role = m.role === "user" ? "sender" : m.role === "system" ? "system" : "responder";
      items.push({
        id: m.id,
        role,
        content: m.content,
        ...(role === "responder" ? { markdown: m.content } : {}),
      });
      meta[m.id] = {
        label: m.role === "user" ? "You" : m.role === "system" ? "System" : "Assistant",
        model: m.role === "assistant" ? modelOf(m) : undefined,
        when: m.timestamp ? formatRelative(m.timestamp) : undefined,
      };
    }
    return { items, chips, meta };
  });
</script>

<div class="transcript">
  <ChatMessageList
    messages={built.items}
    autoscroll={false}
    jump={false}
    ariaLabel="Conversation transcript"
  >
    {#snippet message(msg)}
      {#if msg.role === TOOL_ROLE}
        <div class="tool-row">
          <ToolCallLog chips={built.chips[msg.id] ?? []} />
        </div>
      {:else}
        <ChatMessage role={msg.role} content={msg.content} markdown={msg.markdown}>
          {#snippet header()}
            {@const m = built.meta[msg.id]}
            <span class="msg-head">
              <span class="msg-head__who">{m?.label ?? ""}</span>
              {#if m?.model}<span class="msg-head__model">{m.model}</span>{/if}
              {#if m?.when}<span class="msg-head__when">{m.when}</span>{/if}
            </span>
          {/snippet}
        </ChatMessage>
      {/if}
    {/snippet}
    {#snippet empty()}
      <EmptyPanel
        icon="chat"
        title="No messages in this session"
        body="The session exists but holds nothing yet."
      />
    {/snippet}
  </ChatMessageList>
</div>

<style>
  .transcript {
    min-width: 0;
    --chat-message-list-padding: var(--nl-space-4) var(--nl-space-5) var(--nl-space-5);
    --chat-message-list-gap: var(--nl-space-4);
    --chat-message-max-width: min(100%, 76ch);
    --chat-message-sender-background: var(--nl-accent-soft);
    --chat-message-sender-color: var(--nl-accent-soft-ink);
    --chat-message-responder-background: var(--nl-surface-2);
    --chat-message-responder-color: var(--nl-ink);
    --chat-message-bubble-border-radius: var(--nl-radius-lg);
    --chat-message-font-size: var(--nl-text-base);
    --chat-message-header-font-size: var(--nl-text-xs);
    --chat-message-header-color: var(--nl-ink-3);
    --chat-message-code-font-family: var(--nl-font-mono);
    --chat-message-code-background: var(--nl-surface-3);
    --chat-message-pre-background: var(--nl-surface-3);
    --chat-message-link-color: var(--nl-accent);
  }
  .tool-row {
    padding: 0 var(--nl-space-2);
  }
  .msg-head {
    display: inline-flex;
    align-items: baseline;
    flex-wrap: wrap;
    gap: var(--nl-space-2);
  }
  .msg-head__who {
    font-weight: var(--nl-weight-medium);
  }
  .msg-head__model {
    font-family: var(--nl-font-mono);
  }
  .msg-head__when {
    color: var(--nl-ink-3);
  }
  @media (max-width: 640px) {
    .transcript {
      --chat-message-list-padding: var(--nl-space-3);
    }
  }
</style>
