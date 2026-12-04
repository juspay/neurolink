<script lang="ts">
  import { onMount } from "svelte";
  import { Tabs } from "@juspay/svelte-ui-components";
  import { page } from "$app/state";
  import { replaceState } from "$app/navigation";
  import PageHeader from "$lib/components/common/PageHeader.svelte";
  import DictateTab from "$lib/components/voice/DictateTab.svelte";
  import DictionaryTab from "$lib/components/voice/DictionaryTab.svelte";
  import FilesTab from "$lib/components/voice/FilesTab.svelte";
  import HistoryTab from "$lib/components/voice/HistoryTab.svelte";
  import MacAppTab from "$lib/components/voice/MacAppTab.svelte";
  import AppBrandIcon from "$lib/components/common/AppBrandIcon.svelte";
  import AppIcon from "$lib/components/common/AppIcon.svelte";
  import { downloads } from "$lib/api/downloads";
  import SettingsTab from "$lib/components/voice/SettingsTab.svelte";
  import SpeakTab from "$lib/components/voice/SpeakTab.svelte";
  import { dictation } from "$lib/state/dictation.svelte";
  import { session } from "$lib/state/session.svelte";

  /**
   * Voice — the Vaani app in the dashboard: Dictate (Home), History, Dictionary, Files, Settings,
   * plus Speak. `/voice?tab=…` so a link lands on the right one; the old `live` id opens Dictate.
   */
  const TABS = [
    { key: "dictate", label: "Dictate" },
    { key: "history", label: "History" },
    { key: "dictionary", label: "Dictionary" },
    { key: "files", label: "Files" },
    { key: "settings", label: "Settings" },
    { key: "speak", label: "Speak" },
    { key: "mac", label: "Mac app" },
  ];
  let tab = $state("dictate");

  const MAC_PROMPT_KEY = "nl.voice.macPromptDismissed";
  /** "Get Vaani for Mac" above Dictate: Mac visitors only, once a build exists, until dismissed. */
  let macPrompt = $state(false);

  function dismissMacPrompt(): void {
    macPrompt = false;
    try {
      localStorage.setItem(MAC_PROMPT_KEY, "1");
    } catch {
      // Storage blocked: the prompt simply returns next visit.
    }
  }

  function keyOf(raw: string | null): string {
    if (raw === "live") return "dictate";
    return TABS.some((t) => t.key === raw) ? (raw as string) : "dictate";
  }

  onMount(() => {
    tab = keyOf(page.url.searchParams.get("tab") ?? page.url.hash.replace(/^#/, ""));
    void dictation.loadCapabilities();
    let dismissed = false;
    try {
      dismissed = localStorage.getItem(MAC_PROMPT_KEY) === "1";
    } catch {
      dismissed = false;
    }
    if (!dismissed && /Macintosh|Mac OS X/.test(navigator.userAgent)) {
      downloads
        .vaani()
        .then((r) => (macPrompt = r.available))
        .catch(() => (macPrompt = false));
    }
    return () => {
      if (dictation.phase === "listening") dictation.cancel(true);
    };
  });

  $effect(() => {
    void session.user?.id;
    dictation.bind();
  });

  function go(key: string): void {
    tab = keyOf(key);
    replaceState(`?tab=${tab}`, {});
  }
</script>

<svelte:head>
  <title>Voice · NeuroLink Dashboard</title>
</svelte:head>

<div class="nl-page">
  <PageHeader
    title="Voice"
    lead="Dictate in any mix of languages and get clean text in the script you chose — the same transcribe calls the Vaani app makes."
  />

  <div class="tabs">
    <Tabs items={TABS} activeKey={tab} onkeychange={go} ariaLabel="Voice sections" />
  </div>

  {#if tab === "dictate"}
    {#if macPrompt}
      <div class="mac-prompt">
        <AppBrandIcon app="vaani" size={32} />
        <span
          >Dictate in every app with <strong>Vaani for Mac</strong>, signed in with this account.</span
        >
        <button type="button" class="mac-prompt__go" onclick={() => go("mac")}>Get the app</button>
        <button type="button" class="mac-prompt__x" onclick={dismissMacPrompt} aria-label="Dismiss">
          <AppIcon name="x" size={14} />
        </button>
      </div>
    {/if}
    <DictateTab ongo={go} />
  {:else if tab === "history"}
    <HistoryTab ongo={go} />
  {:else if tab === "dictionary"}
    <DictionaryTab />
  {:else if tab === "files"}
    <FilesTab ongo={go} />
  {:else if tab === "settings"}
    <SettingsTab />
  {:else if tab === "mac"}
    <MacAppTab />
  {:else}
    <SpeakTab />
  {/if}
</div>

<style>
  .mac-prompt {
    display: flex;
    align-items: center;
    gap: var(--nl-space-3);
    margin-bottom: var(--nl-space-4);
    padding: var(--nl-space-2) var(--nl-space-3) var(--nl-space-2) var(--nl-space-4);
    border: 1px solid var(--nl-line);
    border-radius: var(--nl-radius-lg);
    background: var(--nl-accent-soft);
    color: var(--nl-ink);
    font-size: var(--nl-text-sm);
  }
  .mac-prompt span {
    flex: 1;
    min-width: 0;
  }
  .mac-prompt__go {
    flex: none;
    padding: var(--nl-space-1) var(--nl-space-3);
    border: 0;
    border-radius: var(--nl-radius-md);
    background: var(--nl-accent);
    color: var(--nl-accent-ink);
    font-size: var(--nl-text-sm);
    font-weight: var(--nl-weight-medium);
  }
  .mac-prompt__x {
    flex: none;
    padding: var(--nl-space-1);
    border: 0;
    border-radius: var(--nl-radius-sm);
    background: none;
    color: var(--nl-ink-2);
  }
  .tabs {
    margin-top: calc(-1 * var(--nl-space-2));
    min-width: 0;
    overflow-x: auto;
  }
</style>
