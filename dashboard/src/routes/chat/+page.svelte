<script lang="ts">
  import { onMount } from "svelte";
  import { page } from "$app/state";
  import ChatSettingsPanel from "$lib/components/chat/ChatSettingsPanel.svelte";
  import ChatSurface from "$lib/components/chat/ChatSurface.svelte";
  import AppIcon from "$lib/components/common/AppIcon.svelte";
  import type { ChatSettings } from "$lib/api/chat";
  import { activeProviders } from "$lib/state/activeProviders.svelte";

  const STORAGE_KEY = "nl.chat.settings";

  let settings = $state<ChatSettings>({ temperature: 0.7 });
  let settingsOpen = $state(false);

  onMount(() => {
    try {
      const saved = localStorage.getItem(STORAGE_KEY);
      if (saved) settings = { temperature: 0.7, ...(JSON.parse(saved) as ChatSettings) };
    } catch {
      /* keep defaults */
    }
    // `/chat?skill=<name>` (from Skills → "Use in chat") adds that skill to the request and opens the panel.
    const linked = page.url.searchParams.getAll("skill").filter(Boolean);
    if (linked.length) {
      update({ ...settings, skills: [...new Set([...(settings.skills ?? []), ...linked])] });
      settingsOpen = true;
    }
    // Which providers answer now; the settings panel then picks the first active one.
    void activeProviders.load();
  });

  function update(next: ChatSettings): void {
    settings = next;
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
    } catch {
      /* private mode */
    }
  }
</script>

<svelte:head>
  <title>Chat · NeuroLink Dashboard</title>
</svelte:head>

<div class="chat-page" class:chat-page--settings-open={settingsOpen}>
  <div class="chat-page__main">
    <ChatSurface {settings} onsettings={() => (settingsOpen = !settingsOpen)} />
  </div>

  <aside class="chat-page__aside" aria-label="Request settings">
    <div class="aside__head">
      <h2>Request</h2>
      <button
        class="aside__close"
        type="button"
        onclick={() => (settingsOpen = false)}
        aria-label="Close settings"><AppIcon name="x" size={16} /></button
      >
    </div>
    <ChatSettingsPanel {settings} onchange={update} />
  </aside>
  <button
    class="chat-page__backdrop"
    type="button"
    tabindex="-1"
    aria-label="Close settings"
    onclick={() => (settingsOpen = false)}
  ></button>
</div>

<style>
  .chat-page {
    display: grid;
    grid-template-columns: minmax(0, 1fr) 320px;
    gap: var(--nl-space-4);
    height: calc(100dvh - var(--nl-topbar-h));
    padding: var(--nl-space-4) var(--nl-gutter);
    max-width: var(--nl-content-max);
    margin-inline: auto;
    width: 100%;
  }
  .chat-page__main {
    min-height: 0;
    min-width: 0;
  }
  .chat-page__aside {
    display: flex;
    flex-direction: column;
    gap: var(--nl-space-4);
    min-height: 0;
    overflow-y: auto;
    padding: var(--nl-space-4) var(--nl-space-5) var(--nl-space-5);
    background: var(--nl-surface);
    border: 1px solid var(--nl-line);
    border-radius: var(--nl-radius-lg);
    box-shadow: var(--nl-shadow-1);
  }
  .aside__head {
    display: flex;
    align-items: center;
    justify-content: space-between;
  }
  .aside__head h2 {
    font-size: var(--nl-text-md);
  }
  .aside__close {
    display: none;
    place-items: center;
    width: 28px;
    height: 28px;
    border: 0;
    border-radius: var(--nl-radius-sm);
    background: transparent;
    color: var(--nl-ink-2);
  }
  .chat-page__backdrop {
    display: none;
  }
  @media (max-width: 1100px) {
    .chat-page {
      grid-template-columns: minmax(0, 1fr);
    }
    .chat-page__aside {
      position: fixed;
      inset: 0 0 0 auto;
      width: min(360px, 92vw);
      border-radius: 0;
      transform: translateX(100%);
      transition: transform var(--nl-dur) var(--nl-ease-out);
      z-index: var(--nl-z-sheet);
    }
    .chat-page--settings-open .chat-page__aside {
      transform: none;
      box-shadow: var(--nl-shadow-3);
    }
    .aside__close {
      display: grid;
    }
    .chat-page__backdrop {
      display: block;
      position: fixed;
      inset: 0;
      border: 0;
      padding: 0;
      background: var(--nl-overlay);
      opacity: 0;
      pointer-events: none;
      transition: opacity var(--nl-dur) var(--nl-ease-out);
      z-index: calc(var(--nl-z-sheet) - 1);
    }
    .chat-page--settings-open .chat-page__backdrop {
      opacity: 1;
      pointer-events: auto;
    }
  }
  @media (max-width: 640px) {
    .chat-page {
      padding: var(--nl-space-2) var(--nl-space-2);
    }
  }
</style>
