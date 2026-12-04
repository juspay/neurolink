<script lang="ts">
  import { Button, Chat, ChatController, MarkdownText } from "@juspay/svelte-ui-components";
  import AppIcon from "$lib/components/common/AppIcon.svelte";
  import Notice from "$lib/components/common/Notice.svelte";
  import ShowAsCode from "$lib/components/common/ShowAsCode.svelte";
  import TurnActivity from "./TurnActivity.svelte";
  import { chatCliCode, chatSdkCode } from "./chatCode";
  import { describeError } from "$lib/api";
  import {
    MAX_ATTACHMENT_BYTES,
    MAX_ATTACHMENTS,
    STREAM_ROUTE_ACCEPTS,
    createAgentStreamTransport,
    newSessionId,
    readAttachments,
    type ChatAttachments,
    type ChatFailure,
    type ChatSettings,
    type ChatTurnEvent,
  } from "$lib/api/chat";
  import { activeProviders } from "$lib/state/activeProviders.svelte";
  import { catalog } from "$lib/state/catalog.svelte";
  import { session } from "$lib/state/session.svelte";

  /**
   * The conversation. State lives in the library's ChatController; this component owns the session id,
   * the per-turn activity (tool calls, usage) and the error surface, and renders the library's Chat.
   */
  type Props = { settings: ChatSettings; onsettings: () => void };
  let { settings, onsettings }: Props = $props();

  let sessionId = $state(newSessionId());
  let value = $state("");
  let error = $state<string | null>(null);
  /** The last turn's failure as the server described it: shown inline, with what to do next. */
  let failure = $state<ChatFailure | null>(null);
  let events = $state<ChatTurnEvent[]>([]);
  /** Files waiting in the composer (the library's Chat owns adding and removing them). */
  let pending = $state<File[]>([]);
  let attachError = $state<string | null>(null);
  /** What the current turn carries; kept after it so Retry resends the same files. */
  let turnAttachments: ChatAttachments = {};
  let sentFiles = $state<File[]>([]);

  const ACCEPT = "image/*,application/pdf,text/*,.md,.csv,.json,.yaml,.yml,.xml,.html,.docx,.xlsx";

  // The transport reads the prop through a closure at send time, so changing a control applies to the next turn.
  const chat = new ChatController({
    typewriter: false,
    transport: createAgentStreamTransport({
      settings: () => settings,
      attachments: () => turnAttachments,
      onEvent: (e) => (events = [...events, e]),
      onFailure: (f) => {
        failure = f;
        // A refused key or a spent budget is remembered by the server; re-check so the pickers stop
        // offering the provider.
        if (f.providerUnusable && settings.provider)
          void activeProviders.refresh(settings.provider);
      },
    }),
  });

  const noActiveProvider = $derived(
    activeProviders.loaded && !activeProviders.loading && activeProviders.active.length === 0,
  );

  const providerLabel = $derived.by(() => {
    const p = settings.provider ? catalog.byId(settings.provider) : undefined;
    const model = settings.model ?? activeProviders.modelsOf(settings.provider)?.defaultModel;
    if (!p) return activeProviders.loaded ? "No provider chosen" : "Checking providers…";
    return model ? `${p.name} · ${model}` : p.name;
  });

  const SUGGESTIONS = [
    "Summarise the refund policy for a merchant in three bullets",
    "Draft a polite reply to a customer whose UPI payment failed twice",
    "Explain what a 429 RESOURCE_EXHAUSTED from Vertex means and what to do",
  ];

  /** The composer already added the files; drop the ones the route would refuse and say why. */
  function attach(): void {
    const tooBig = pending.filter((f) => f.size > MAX_ATTACHMENT_BYTES);
    let kept = pending.filter((f) => f.size <= MAX_ATTACHMENT_BYTES);
    const tooMany = kept.length > MAX_ATTACHMENTS;
    if (tooMany) kept = kept.slice(0, MAX_ATTACHMENTS);
    pending = kept;
    attachError = tooBig.length
      ? `${tooBig.map((f) => f.name).join(", ")} ${tooBig.length === 1 ? "is" : "are"} over ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MB and ${tooBig.length === 1 ? "was" : "were"} not attached.`
      : tooMany
        ? `Up to ${MAX_ATTACHMENTS} files per message; the rest were not attached.`
        : null;
  }

  async function send(text: string, files: File[] = []): Promise<void> {
    error = null;
    failure = null;
    attachError = null;
    events = [];
    try {
      turnAttachments = files.length ? await readAttachments(files) : {};
      sentFiles = files;
    } catch (e) {
      error = `Couldn't read an attachment: ${describeError(e)}`;
      return;
    }
    try {
      await chat.send(text);
    } catch (e) {
      error = describeError(e);
    } finally {
      void session.refresh();
    }
  }

  function reset(): void {
    chat.stop();
    chat.reset();
    events = [];
    error = null;
    failure = null;
    attachError = null;
    pending = [];
    sentFiles = [];
    turnAttachments = {};
    sessionId = newSessionId();
  }

  const codeInput = $derived.by(() => {
    const shown = pending.length ? pending : sentFiles;
    return {
      settings,
      text: lastUserMessage() ?? (value.trim() || "Hello"),
      sessionId,
      images: shown.filter((f) => f.type.startsWith("image/")).map((f) => f.name),
      files: shown.filter((f) => !f.type.startsWith("image/")).map((f) => f.name),
    };
  });
  const sdkCode = $derived(chatSdkCode(codeInput));
  const cliCode = $derived(chatCliCode(codeInput));

  function lastUserMessage(): string | undefined {
    for (let i = chat.messages.length - 1; i >= 0; i--) {
      const m = chat.messages[i];
      if (m && (m.role === "sender" || m.role === "user")) return m.content;
    }
    return undefined;
  }

  const streamingNow = $derived(chat.isStreaming);
</script>

<section class="surface">
  <div class="surface__chat">
    <Chat
      messages={chat.messages}
      bind:value
      bind:attachments={pending}
      accept={ACCEPT}
      multiple={true}
      onattach={STREAM_ROUTE_ACCEPTS.attachments ? attach : undefined}
      title={providerLabel}
      subtitle={`session ${sessionId.slice(-8)}`}
      placeholder="Message… (Shift+Enter for a new line)"
      streaming={streamingNow}
      disabled={streamingNow}
      toolStatus={chat.toolStatus}
      suggestions={chat.messages.length ? [] : SUGGESTIONS}
      onsend={(text: string, files: File[]) => void send(text, files)}
      onsuggestion={(text: string) => void send(text)}
      onstop={() => chat.stop()}
      onretry={() => void chat.retry()}
    >
      {#snippet headerActions()}
        <button class="icon-btn" type="button" onclick={reset} title="New chat"
          ><AppIcon name="plus" size={16} /><span>New chat</span></button
        >
        <button
          class="icon-btn icon-btn--settings"
          type="button"
          onclick={onsettings}
          title="Request settings"><AppIcon name="settings" size={16} /></button
        >
      {/snippet}
      {#snippet messageBody(msg)}
        {#if msg.role === "responder" && !msg.streaming && msg.content}
          <MarkdownText markdown={msg.content} />
        {:else}
          <span class="plain">{msg.content}</span>
        {/if}
      {/snippet}
      {#snippet empty()}
        <div class="empty">
          <img src="/neurolink-mark.svg" alt="" width="36" height="36" />
          <h2>Talk to any model</h2>
          <p>
            Pick a provider and model in Request settings; the first active one is chosen for you.
            Every message is a real <code>stream()</code> call; the session lands in Memory.
          </p>
        </div>
      {/snippet}
    </Chat>
  </div>

  <TurnActivity {events} streaming={streamingNow} />

  {#if sentFiles.length && chat.messages.length}
    <p class="surface__sent">
      <AppIcon name="upload" size={14} />
      Last message sent with {sentFiles.length}
      {sentFiles.length === 1 ? "attachment" : "attachments"}: {sentFiles
        .map((f) => f.name)
        .join(", ")}
    </p>
  {/if}

  {#if noActiveProvider}
    <div class="surface__error">
      <Notice tone="warn" title="No provider is available right now.">
        Nothing configured on this server answered its check, and you have no working key of your
        own. <a href="/settings#keys">Add your own key or endpoint in Settings →</a>
      </Notice>
    </div>
  {/if}

  {#if failure}
    <div class="surface__error">
      <Notice tone="err" title={failure.title}
        >{failure.message}
        {#if failure.hint}<span class="surface__hint">{failure.hint}</span>{/if}
        {#snippet action()}<Button
            text="Retry"
            variant="ghost"
            size="sm"
            onclick={() => {
              failure = null;
              void chat.retry();
            }}
          />{/snippet}
      </Notice>
    </div>
  {/if}

  {#if attachError}
    <div class="surface__error">
      <Notice tone="warn">{attachError}</Notice>
    </div>
  {/if}

  {#if error}
    <div class="surface__error">
      <Notice tone="err" title="The last turn failed."
        >{error}
        {#snippet action()}<Button
            text="Retry"
            variant="ghost"
            size="sm"
            onclick={() => void chat.retry()}
          />{/snippet}
      </Notice>
    </div>
  {/if}

  <div class="surface__code">
    <ShowAsCode sdk={sdkCode} cli={cliCode} />
  </div>
</section>

<style>
  .surface {
    display: flex;
    flex-direction: column;
    min-height: 0;
    height: 100%;
    background: var(--nl-surface);
    border: 1px solid var(--nl-line);
    border-radius: var(--nl-radius-lg);
    box-shadow: var(--nl-shadow-1);
    overflow: hidden;
    /* Chat family bridged to tokens. */
    --chat-background: var(--nl-surface);
    --chat-header-background: var(--nl-surface);
    --chat-header-border: 1px solid var(--nl-line);
    --chat-header-title-color: var(--nl-ink);
    --chat-header-subtitle-color: var(--nl-ink-3);
    --chat-message-sender-background: var(--nl-accent-soft);
    --chat-message-sender-color: var(--nl-accent-soft-ink);
    --chat-message-responder-background: var(--nl-surface-2);
    --chat-message-responder-color: var(--nl-ink);
    --chat-message-border-radius: var(--nl-radius-lg);
    --chat-message-font-size: var(--nl-text-base);
    --chat-composer-background: var(--nl-surface);
    --chat-composer-border: 1px solid var(--nl-line-strong);
    --chat-composer-border-radius: var(--nl-radius-lg);
    --chat-composer-font-family: var(--nl-font-sans);
    --chat-composer-send-background: var(--nl-accent);
    --chat-composer-send-color: var(--nl-accent-ink);
    --chat-suggestion-background: var(--nl-surface);
    --chat-suggestion-border: 1px solid var(--nl-line);
    --chat-suggestion-color: var(--nl-ink);
    --chat-suggestion-border-radius: var(--nl-radius-pill);
  }
  .surface__chat {
    flex: 1;
    min-height: 0;
    display: flex;
  }
  .surface__chat :global(> *) {
    flex: 1;
    min-height: 0;
  }
  .icon-btn {
    display: inline-flex;
    align-items: center;
    gap: var(--nl-space-1);
    height: var(--nl-control-h-sm);
    padding: 0 var(--nl-space-2);
    border: 1px solid var(--nl-line);
    border-radius: var(--nl-radius-md);
    background: var(--nl-surface);
    color: var(--nl-ink-2);
    font-size: var(--nl-text-xs);
    font-weight: var(--nl-weight-medium);
  }
  .icon-btn:hover {
    background: var(--nl-surface-2);
    color: var(--nl-ink);
  }
  .icon-btn--settings {
    display: none;
  }
  .plain {
    white-space: pre-wrap;
  }
  .empty {
    display: grid;
    justify-items: center;
    text-align: center;
    gap: var(--nl-space-2);
    padding: var(--nl-space-10) var(--nl-space-6);
    color: var(--nl-ink-2);
  }
  .empty img {
    border-radius: 50%;
    margin-bottom: var(--nl-space-2);
  }
  .empty h2 {
    color: var(--nl-ink);
    font-size: var(--nl-text-lg);
  }
  .empty p {
    max-width: 46ch;
    font-size: var(--nl-text-sm);
  }
  .surface__sent {
    display: flex;
    align-items: center;
    gap: var(--nl-space-2);
    padding: var(--nl-space-2) var(--nl-space-4) 0;
    color: var(--nl-ink-3);
    font-size: var(--nl-text-xs);
    overflow-wrap: anywhere;
  }
  .surface__hint {
    color: var(--nl-ink-3);
  }
  .surface__error {
    padding: var(--nl-space-3) var(--nl-space-4) 0;
  }
  .surface__code {
    padding: var(--nl-space-3) var(--nl-space-4);
    border-top: 1px solid var(--nl-line);
    display: grid;
    justify-items: start;
  }
  @media (max-width: 1100px) {
    .icon-btn--settings {
      display: inline-flex;
    }
  }
</style>
