<script lang="ts">
  import { Button, Chat, ChatController, MarkdownText } from "@juspay/svelte-ui-components";
  import TurnActivity from "$lib/components/chat/TurnActivity.svelte";
  import AppIcon from "$lib/components/common/AppIcon.svelte";
  import Notice from "$lib/components/common/Notice.svelte";
  import { describeError } from "$lib/api";
  import { createAgentStreamTransport, type ChatSettings, type ChatTurnEvent } from "$lib/api/chat";
  import { activeProviders } from "$lib/state/activeProviders.svelte";
  import { session } from "$lib/state/session.svelte";

  /**
   * Run the agent as it is on the form right now. The transport reads `settings()` at send time, so every
   * turn uses the saved-plus-edited configuration; the notes name whatever the server cannot honour yet.
   */
  type Props = {
    title: string;
    subtitle: string;
    settings: () => ChatSettings;
    notes: string[];
    onmessage?: (text: string) => void;
  };
  let { title, subtitle, settings, notes, onmessage }: Props = $props();

  let value = $state("");
  let error = $state<string | null>(null);
  let events = $state<ChatTurnEvent[]>([]);

  const chat = new ChatController({
    typewriter: false,
    transport: createAgentStreamTransport({
      // Read the prop at send time, so the latest form always wins.
      settings: () => settings(),
      onEvent: (e) => (events = [...events, e]),
      onFailure: (f) => {
        error = f.hint ? `${f.title} ${f.message} ${f.hint}` : `${f.title} ${f.message}`;
        const provider = settings().provider;
        if (f.providerUnusable && provider) void activeProviders.refresh(provider);
      },
    }),
  });

  const streamingNow = $derived(chat.isStreaming);

  async function send(text: string): Promise<void> {
    error = null;
    events = [];
    onmessage?.(text);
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
  }
</script>

<section class="run" aria-label="Run the agent">
  <div class="run__chat">
    <Chat
      messages={chat.messages}
      bind:value
      {title}
      {subtitle}
      placeholder="Message the agent… (Enter to send)"
      streaming={streamingNow}
      disabled={streamingNow}
      toolStatus={chat.toolStatus}
      onsend={(text: string) => void send(text)}
      onstop={() => chat.stop()}
      onretry={() => void chat.retry()}
    >
      {#snippet headerActions()}
        <button class="icon-btn" type="button" onclick={reset} title="Start a new run"
          ><AppIcon name="refresh" size={14} /><span>New run</span></button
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
          <span class="empty__icon"><AppIcon name="play" size={20} /></span>
          <h3>Try it as you build it</h3>
          <p>
            Every message here is a real <code>stream()</code> call with the configuration on the left
            — saved or not.
          </p>
        </div>
      {/snippet}
    </Chat>
  </div>

  <TurnActivity {events} streaming={streamingNow} />

  {#if notes.length}
    <div class="run__notes">
      <Notice tone="warn" title="About this run.">
        {notes.join(" ")}
      </Notice>
    </div>
  {/if}

  {#if error}
    <div class="run__error">
      <Notice tone="err" title="The run failed."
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
</section>

<style>
  .run {
    display: flex;
    flex-direction: column;
    min-height: 0;
    height: 100%;
    background: var(--nl-surface);
    border: 1px solid var(--nl-line);
    border-radius: var(--nl-radius-lg);
    box-shadow: var(--nl-shadow-1);
    overflow: hidden;
    /* Chat family bridged to tokens (same recipe as ChatSurface). */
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
  }
  .run__chat {
    flex: 1;
    min-height: 0;
    display: flex;
  }
  .run__chat :global(> *) {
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
  .plain {
    white-space: pre-wrap;
  }
  .empty {
    display: grid;
    justify-items: center;
    text-align: center;
    gap: var(--nl-space-2);
    padding: var(--nl-space-8) var(--nl-space-5);
    color: var(--nl-ink-2);
  }
  .empty__icon {
    display: grid;
    place-items: center;
    width: 40px;
    height: 40px;
    border-radius: var(--nl-radius-md);
    background: var(--nl-accent-soft);
    color: var(--nl-accent-soft-ink);
  }
  .empty h3 {
    color: var(--nl-ink);
    font-size: var(--nl-text-md);
  }
  .empty p {
    max-width: 38ch;
    font-size: var(--nl-text-sm);
  }
  .run__notes,
  .run__error {
    padding: var(--nl-space-3) var(--nl-space-4);
    border-top: 1px solid var(--nl-line);
  }
</style>
