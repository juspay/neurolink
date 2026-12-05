<script lang="ts">
  import { onDestroy, onMount } from "svelte";
  import {
    Button,
    Input,
    MediaPlayer,
    Select,
    SpeechSynthesisController,
  } from "@juspay/svelte-ui-components";
  import type { DashboardTtsVoice } from "@nl-types";
  import AppIcon from "$lib/components/common/AppIcon.svelte";
  import Notice from "$lib/components/common/Notice.svelte";
  import Panel from "$lib/components/common/Panel.svelte";
  import ShowAsCode from "$lib/components/common/ShowAsCode.svelte";
  import StatusPill from "$lib/components/common/StatusPill.svelte";
  import { describeError } from "$lib/api";
  import { voice as voiceApi } from "$lib/api/voice";

  type VoiceClip = {
    id: string;
    at: number;
    text: string;
    voice: string;
    source: "server" | "browser";
    url?: string;
    seconds?: number;
    latencyMs?: number;
    error?: string;
  };

  /** Clips spoken this visit, newest first; their object URLs are freed as they fall off. */
  let clips = $state<VoiceClip[]>([]);

  function addClip(clip: VoiceClip): void {
    const next = [clip, ...clips];
    for (const dropped of next.splice(50)) if (dropped.url) URL.revokeObjectURL(dropped.url);
    clips = next;
  }

  function formatTime(at: number): string {
    return new Date(at).toLocaleTimeString([], {
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
  }

  /**
   * Speak: text to speech. Server voices come from `GET /v1/audio/voices` and play through
   * `POST /v1/audio/speech` (OpenAI-compatible) when the NeuroLink server mounts a TTS route;
   * otherwise the browser's own `speechSynthesis` speaks, through the library's controller, and
   * every control says so — a browser voice is not a NeuroLink voice.
   */
  const TAGS = ["[whisper]", "[excited]", "[laughing]", "[pause]", "[pitch up]"];
  const DEFAULT_TEXT =
    "Hello from NeuroLink. Speech recognition and synthesis, from one server. This sentence was written to be spoken.";

  let text = $state(DEFAULT_TEXT);
  let serverVoices = $state<DashboardTtsVoice[]>([]);
  let serverStatus = $state<"checking" | "available" | "unavailable">("checking");
  let serverNote = $state("");
  let selected = $state("");
  let speaking = $state(false);
  let error = $state<string | null>(null);
  let currentUrl = $state<string | null>(null);

  const synth = new SpeechSynthesisController({
    onSpeakingChange: (on: boolean) => (speaking = on),
    onError: (message: string) => (error = message),
  });

  const browserVoices = $derived<DashboardTtsVoice[]>(
    synth.voices.map((v) => ({
      id: `browser:${v.voiceURI}`,
      name: `${v.name} (${v.lang})`,
      source: "browser",
      lang: v.lang,
    })),
  );
  const voices = $derived<DashboardTtsVoice[]>([
    ...serverVoices,
    ...(browserVoices.length || !synth.supported
      ? browserVoices
      : [{ id: "browser:default", name: "Default voice", source: "browser" as const }]),
  ]);
  const items = $derived(
    voices.map((v) => ({
      id: v.id,
      label: v.source === "server" ? `${v.name} · server` : `${v.name} · browser voice`,
    })),
  );
  const chosen = $derived(voices.find((v) => v.id === selected) ?? voices[0] ?? null);
  const usingBrowser = $derived(chosen?.source === "browser");
  const canSpeak = $derived(
    text.trim().length > 0 && chosen !== null && (chosen.source === "server" || synth.supported),
  );

  onMount(() => {
    synth.initialize();
    void loadVoices();
  });
  onDestroy(() => {
    synth.destroy();
  });

  async function loadVoices(): Promise<void> {
    serverStatus = "checking";
    try {
      serverVoices = await voiceApi.ttsVoices(AbortSignal.timeout(6000));
      if (serverVoices.length) {
        serverStatus = "available";
        serverNote = `${serverVoices.length} server voice${serverVoices.length === 1 ? "" : "s"}`;
      } else {
        serverStatus = "unavailable";
        serverNote = "this NeuroLink server has no TTS route";
      }
    } catch (e) {
      serverStatus = "unavailable";
      serverNote = `server TTS unavailable (${describeError(e)})`;
      serverVoices = [];
    }
  }

  async function speak(): Promise<void> {
    if (!chosen || !canSpeak) return;
    error = null;
    const spoken = text.trim();
    if (chosen.source === "browser") {
      const native = synth.voices.find((v) => `browser:${v.voiceURI}` === chosen.id);
      synth.speak(spoken, native ? { voice: native } : undefined);
      addClip({
        id: crypto.randomUUID(),
        at: Date.now(),
        text: spoken,
        voice: chosen.name,
        source: "browser",
      });
      return;
    }
    speaking = true;
    const t0 = performance.now();
    const clip: VoiceClip = {
      id: crypto.randomUUID(),
      at: Date.now(),
      text: spoken,
      voice: chosen.name,
      source: "server",
    };
    try {
      const blob = await voiceApi.speak({ input: spoken, voice: chosen.id });
      clip.latencyMs = Math.round(performance.now() - t0);
      clip.url = URL.createObjectURL(blob);
      currentUrl = clip.url;
    } catch (e) {
      clip.error = describeError(e);
      error = clip.error;
    } finally {
      speaking = false;
      addClip(clip);
    }
  }

  function stop(): void {
    if (usingBrowser) synth.stop();
    else currentUrl = null;
  }

  const sdkCode = $derived(
    `import { NeuroLink } from "@juspay/neurolink";

const neurolink = new NeuroLink();
const audio = await neurolink.generateSpeech({
  text: ${JSON.stringify(text.trim().slice(0, 120))},
  voice: ${JSON.stringify(chosen?.source === "server" ? chosen.id : "default")},
  format: "wav",
});`,
  );
</script>

<div class="speak">
  {#if serverStatus === "unavailable"}
    <Notice tone="info" title="Browser voice.">
      {serverNote}. Speech is synthesised by this browser's own engine, not by NeuroLink; nothing is
      sent anywhere.
      {#snippet action()}
        <Button text="Check again" variant="ghost" size="sm" onclick={() => loadVoices()} />
      {/snippet}
    </Notice>
  {/if}
  {#if error}<Notice tone="err">{error}</Notice>{/if}

  <Panel>
    <form
      class="form"
      onsubmit={(e) => {
        e.preventDefault();
        void speak();
      }}
    >
      <div class="text">
        <Input
          label="Text to speak"
          value={text}
          useTextArea={true}
          rows={4}
          autoResize={true}
          maxRows={12}
          maxLength={4000}
          showCount={true}
          oninput={(v: string) => (text = v)}
        />
      </div>
      {#if !usingBrowser && serverVoices.length}
        <div class="tags">
          <span class="tags__label">Insert a tag</span>
          {#each TAGS as tag (tag)}
            <Button
              text={tag}
              variant="secondary"
              size="sm"
              onclick={() => (text = `${text.trimEnd()} ${tag} `.trimStart())}
            />
          {/each}
        </div>
      {/if}
      <div class="row">
        <div class="field">
          <span class="field__label">Voice</span>
          <Select
            {items}
            value={[chosen?.id ?? ""]}
            onchange={(v: string[]) => (selected = v[0] ?? "")}
            ariaLabel="Voice"
            searchable={items.length > 8}
            placeholder={items.length ? "Choose a voice" : "No voices available"}
            disabled={!items.length}
          />
          {#if chosen}
            <span class="field__hint">
              {#if chosen.source === "server"}
                <StatusPill tone="ok" label="Server voice" detail={serverNote} />
              {:else}
                <StatusPill
                  tone="neutral"
                  label="Browser voice"
                  detail="speechSynthesis, on this device"
                />
              {/if}
            </span>
          {/if}
        </div>
        <div class="buttons">
          <Button
            text={speaking ? "Speaking…" : "Speak"}
            type="submit"
            disabled={!canSpeak || speaking}
            loading={speaking && !usingBrowser}
          >
            {#snippet icon()}<AppIcon name="play" size={16} />{/snippet}
          </Button>
          <Button
            text="Stop"
            variant="secondary"
            onclick={stop}
            disabled={!speaking && !currentUrl}
          >
            {#snippet icon()}<AppIcon name="stop" size={16} />{/snippet}
          </Button>
        </div>
      </div>
    </form>

    {#if currentUrl}
      <div class="player">
        <MediaPlayer
          src={currentUrl}
          type="video"
          audioOnly={true}
          controls={false}
          autoplay={true}
          muted={false}
          seekBar={true}
          timeDisplay={true}
          ariaLabel="Synthesised speech"
          onplayerror={(e: unknown) => (error = describeError(e))}
        />
      </div>
    {/if}
  </Panel>

  <Panel
    title="Spoken"
    hint={clips.length
      ? `${clips.length} ${clips.length === 1 ? "clip" : "clips"} this session`
      : undefined}
  >
    {#if !clips.length}
      <p class="muted">
        What you synthesise plays at once and stays here with its latency. Server clips can be
        replayed; browser clips are spoken live and not recorded.
      </p>
    {:else}
      <ol class="clips">
        {#each clips as clip (clip.id)}
          <li class="clip">
            <div class="clip__head">
              <span class="clip__voice"
                >{clip.source === "server" ? "TTS" : "Browser"} · {clip.voice}</span
              >
              <time class="clip__time">{formatTime(clip.at)}</time>
              {#if clip.latencyMs !== undefined}<span>{clip.latencyMs} ms</span>{/if}
              {#if clip.url}
                <span class="clip__play">
                  <Button
                    text="Play"
                    variant="ghost"
                    size="sm"
                    onclick={() => (currentUrl = clip.url ?? null)}
                  />
                </span>
              {/if}
            </div>
            <p class="clip__text" class:clip__text--error={!!clip.error}>
              {clip.error ?? clip.text}
            </p>
          </li>
        {/each}
      </ol>
    {/if}
  </Panel>

  <div class="code"><ShowAsCode sdk={sdkCode} /></div>
</div>

<style>
  .speak {
    display: grid;
    gap: var(--nl-space-4);
  }
  .form {
    display: grid;
    gap: var(--nl-space-4);
  }
  .text {
    --input-width: 100%;
    --input-container-width: 100%;
    --input-margin: 0;
    --input-container-margin: 0;
    --input-font-size: var(--nl-text-lg);
  }
  .tags {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--nl-space-2);
  }
  .tags__label {
    color: var(--nl-ink-3);
    font-size: var(--nl-text-xs);
  }
  .row {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto;
    gap: var(--nl-space-4);
    align-items: end;
    padding-top: var(--nl-space-4);
    border-top: 1px solid var(--nl-line);
    --select-width: 100%;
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
  .field__hint {
    display: flex;
    gap: var(--nl-space-2);
  }
  .buttons {
    display: flex;
    gap: var(--nl-space-2);
  }
  .player {
    margin-top: var(--nl-space-4);
    --media-player-height: 56px;
    --media-player-width: 100%;
    --media-player-border-radius: var(--nl-radius-md);
    --media-player-background: var(--nl-surface-2);
    --media-player-control-color: var(--nl-ink);
    --media-player-control-background-color: var(--nl-surface);
    --media-player-seek-fill-color: var(--nl-accent);
    --media-player-time-color: var(--nl-ink-2);
    --media-player-time-font-family: var(--nl-font-sans);
  }
  .muted {
    color: var(--nl-ink-3);
    font-size: var(--nl-text-sm);
  }
  .clips {
    display: grid;
    gap: var(--nl-space-3);
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .clip {
    display: grid;
    gap: var(--nl-space-1);
    padding: var(--nl-space-3) var(--nl-space-4);
    border: 1px solid var(--nl-line);
    border-radius: var(--nl-radius-md);
  }
  .clip__head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--nl-space-1) var(--nl-space-3);
    color: var(--nl-ink-3);
    font-size: var(--nl-text-xs);
    font-variant-numeric: tabular-nums;
  }
  .clip__voice {
    color: var(--nl-accent-soft-ink);
    font-weight: var(--nl-weight-medium);
  }
  .clip__play {
    margin-left: auto;
  }
  .clip__text {
    max-width: none;
    color: var(--nl-ink);
    font-size: var(--nl-text-md);
    overflow-wrap: anywhere;
  }
  .clip__text--error {
    color: var(--nl-err-ink);
  }
  .code {
    display: flex;
    justify-content: flex-end;
  }
  @media (max-width: 640px) {
    .row {
      grid-template-columns: 1fr;
    }
    .buttons {
      justify-content: stretch;
    }
  }
</style>
