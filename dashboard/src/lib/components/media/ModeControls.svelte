<script lang="ts">
  import { Checkbox, FileInput, Input, Select, Slider } from "@juspay/svelte-ui-components";
  import type {
    DashboardMediaInputFile,
    DashboardMediaMode,
    DashboardMediaProviderInfo,
  } from "@nl-types";
  import AppIcon from "$lib/components/common/AppIcon.svelte";
  import Notice from "$lib/components/common/Notice.svelte";
  import StatusPill from "$lib/components/common/StatusPill.svelte";
  import { readMediaInput } from "$lib/api/media";
  import { formatBytes } from "$lib/utils/format";
  import {
    AVATAR_FORMATS,
    AVATAR_QUALITIES,
    IMAGE_ASPECTS,
    IMAGE_STYLES,
    type MediaDraft,
    MUSIC_FORMATS,
    PPT_ASPECTS,
    PPT_AUDIENCES,
    PPT_THEMES,
    PPT_TONES,
    VIDEO_ASPECTS,
    VIDEO_LENGTHS,
    VIDEO_RESOLUTIONS,
  } from "./mediaMeta";
  import { preferences } from "$lib/state/preferences.svelte";

  /**
   * The controls of one mode, each an option the SDK type has: provider and model, then the mode's own
   * fields. Unset means "the provider's default", which is how the SDK treats an omitted field.
   */
  type Props = {
    mode: DashboardMediaMode;
    draft: MediaDraft;
    providers: DashboardMediaProviderInfo[];
    disabled?: boolean;
    onchange: (next: MediaDraft) => void;
  };
  let { mode, draft, providers, disabled = false, onchange }: Props = $props();

  const roster = $derived(
    providers
      .filter((p) => p.kind === mode)
      .sort((a, b) => Number(b.configured) - Number(a.configured)),
  );
  const providerItems = $derived([
    {
      id: "",
      label: (() => {
        const d = roster.find((p) => p.isDefault);
        return d ? `Default · ${d.name}${d.configured ? "" : " (no key)"}` : "Server default";
      })(),
    },
    ...roster.map((p) => ({
      id: p.id,
      label: p.configured ? p.name : `${p.name} · no key`,
      disabled: !p.configured,
    })),
  ]);
  const currentProviderId = $derived(draft[mode].provider ?? "");
  const current = $derived(
    roster.find((p) => p.id === (currentProviderId || roster.find((r) => r.isDefault)?.id)),
  );
  const modelItems = $derived([
    { id: "", label: current?.models?.[0] ? `Default · ${current.models[0]}` : "Provider default" },
    ...(current?.models ?? []).slice(1).map((m) => ({ id: m, label: m })),
  ]);
  const noneConfigured = $derived(roster.length > 0 && !roster.some((p) => p.configured));

  let fileError = $state<string | null>(null);
  const optional = (items: string[], label: string) => [
    { id: "", label },
    ...items.map((i) => ({ id: i, label: i })),
  ];

  function patch<M extends DashboardMediaMode>(key: M, value: Partial<MediaDraft[M]>): void {
    onchange({ ...draft, [key]: { ...draft[key], ...value } });
  }
  function pick(value: string[]): string | undefined {
    return value[0] || undefined;
  }

  async function readFile(files: File[], target: "image" | "audio"): Promise<void> {
    const file = files[0];
    if (!file) return;
    fileError = null;
    try {
      const input: DashboardMediaInputFile = await readMediaInput(file);
      if (mode === "video") patch("video", { image: input });
      else if (mode === "avatar") patch("avatar", { [target]: input });
    } catch (e) {
      fileError = e instanceof Error ? e.message : "Could not read the file";
    }
  }
</script>

{#snippet fileField(
  label: string,
  current: DashboardMediaInputFile | undefined,
  accept: string,
  hint: string,
  target: "image" | "audio",
  clear: () => void,
)}
  <div class="field field--wide">
    <span class="field__label">{label}</span>
    {#if current}
      <div class="file">
        {#if target === "image" && current.base64}
          <img class="file__thumb" src="data:{current.mimeType};base64,{current.base64}" alt="" />
        {:else}
          <span class="file__icon"><AppIcon name="upload" size={16} /></span>
        {/if}
        <span class="file__main">
          <span class="file__name">{current.name}</span>
          <span class="file__meta">{current.mimeType} · {formatBytes(current.size)}</span>
        </span>
        <button
          class="file__clear"
          type="button"
          onclick={clear}
          {disabled}
          aria-label="Remove file"
        >
          <AppIcon name="x" size={14} />
        </button>
      </div>
    {:else}
      <div class="drop">
        <FileInput
          {accept}
          maxSizeBytes={9 * 1024 * 1024}
          {disabled}
          onfiles={(files: File[]) => void readFile(files, target)}
          onerror={(message: string) => (fileError = message)}
        >
          {#snippet trigger({ dragOver })}
            <div class="drop__inner" class:drop__inner--over={dragOver}>
              <AppIcon name="upload" size={16} />
              <span>{hint}</span>
            </div>
          {/snippet}
        </FileInput>
      </div>
    {/if}
  </div>
{/snippet}

<div class="controls">
  {#if noneConfigured}
    <Notice tone="warn" title="No {mode} provider is configured.">
      {roster.map((p) => p.name).join(", ")} all need a key on the server. The request is refused before
      anything is sent; nothing fails silently.
    </Notice>
  {/if}

  <div class="grid">
    <div class="field">
      <span class="field__label" id="media-provider-{mode}">Provider</span>
      <Select
        items={providerItems}
        value={[currentProviderId]}
        onchange={(v: string[]) => patch(mode, { provider: pick(v), model: undefined })}
        ariaLabelledby="media-provider-{mode}"
        {disabled}
      />
      {#if current}
        <span class="field__hint">
          {#if current.configured}<StatusPill tone="ok" label="Configured" />{:else}<StatusPill
              tone="neutral"
              label="No key"
            />{/if}
        </span>
      {/if}
    </div>

    {#if mode !== "music" && mode !== "avatar"}
      <div class="field">
        <span class="field__label" id="media-model-{mode}">Model</span>
        <Select
          items={modelItems}
          value={[draft[mode].model ?? ""]}
          onchange={(v: string[]) => patch(mode, { model: pick(v) })}
          ariaLabelledby="media-model-{mode}"
          disabled={disabled || modelItems.length <= 1}
        />
      </div>
    {/if}

    {#if mode === "image"}
      <div class="field">
        <span class="field__label" id="media-aspect">Aspect ratio</span>
        <Select
          items={optional(IMAGE_ASPECTS, "Provider default")}
          value={[draft.image.aspectRatio ?? ""]}
          onchange={(v: string[]) =>
            patch("image", { aspectRatio: pick(v) as MediaDraft["image"]["aspectRatio"] })}
          ariaLabelledby="media-aspect"
          {disabled}
        />
      </div>
      <div class="field">
        <span class="field__label" id="media-style">Style</span>
        <Select
          items={optional(IMAGE_STYLES, "None")}
          value={[draft.image.style ?? ""]}
          onchange={(v: string[]) =>
            patch("image", { style: pick(v) as MediaDraft["image"]["style"] })}
          ariaLabelledby="media-style"
          {disabled}
        />
      </div>
      <div class="field">
        <span class="field__label"
          >Images <span class="field__value">{draft.image.numberOfImages ?? 1}</span></span
        >
        <Slider
          value={draft.image.numberOfImages ?? 1}
          min={1}
          max={4}
          step={1}
          ariaLabel="Number of images"
          onchange={(v: number) => patch("image", { numberOfImages: v })}
          {disabled}
        />
      </div>
      <div class="field">
        <span class="field__label"
          >Temperature <span class="field__value"
            >{draft.image.temperature === undefined
              ? "default"
              : draft.image.temperature.toFixed(1)}</span
          ></span
        >
        <Slider
          value={draft.image.temperature ?? 0.5}
          min={0}
          max={1}
          step={0.1}
          ariaLabel="Temperature"
          onchange={(v: number) => patch("image", { temperature: v })}
          {disabled}
        />
      </div>
      <div class="field field--wide">
        <Input
          label="Negative prompt"
          value={draft.image.negativePrompt ?? ""}
          placeholder="What to avoid — blurry, text overlays, watermark"
          maxLength={500}
          oninput={(v: string) => patch("image", { negativePrompt: v || undefined })}
          disable={disabled}
        />
      </div>
    {:else if mode === "video"}
      {@render fileField(
        "Input image",
        draft.video.image,
        "image/*",
        "Drop the first frame here, or choose an image",
        "image",
        () => patch("video", { image: undefined }),
      )}
      <div class="field">
        <span class="field__label" id="media-resolution">Resolution</span>
        <Select
          items={optional(VIDEO_RESOLUTIONS, "Provider default")}
          value={[draft.video.resolution ?? ""]}
          onchange={(v: string[]) =>
            patch("video", { resolution: pick(v) as MediaDraft["video"]["resolution"] })}
          ariaLabelledby="media-resolution"
          {disabled}
        />
      </div>
      <div class="field">
        <span class="field__label" id="media-length">Length</span>
        <Select
          items={[
            { id: "", label: "Provider default" },
            ...VIDEO_LENGTHS.map((s) => ({ id: String(s), label: `${s} s` })),
          ]}
          value={[draft.video.length === undefined ? "" : String(draft.video.length)]}
          onchange={(v: string[]) => patch("video", { length: v[0] ? Number(v[0]) : undefined })}
          ariaLabelledby="media-length"
          {disabled}
        />
        <span class="field__hint">Veo 4 / 6 / 8 s · Kling and Runway 5 / 10 s</span>
      </div>
      <div class="field">
        <span class="field__label" id="media-video-aspect">Aspect ratio</span>
        <Select
          items={optional(VIDEO_ASPECTS, "Provider default")}
          value={[draft.video.aspectRatio ?? ""]}
          onchange={(v: string[]) =>
            patch("video", { aspectRatio: pick(v) as MediaDraft["video"]["aspectRatio"] })}
          ariaLabelledby="media-video-aspect"
          {disabled}
        />
      </div>
      <div class="field field--check">
        <Checkbox
          text="Generate audio"
          checked={draft.video.audio ?? true}
          onclick={(on: boolean) => patch("video", { audio: on })}
          {disabled}
        />
      </div>
    {:else if mode === "music"}
      <div class="field">
        <span class="field__label"
          >Duration <span class="field__value">{draft.music.duration ?? 30} s</span></span
        >
        <Slider
          value={draft.music.duration ?? 30}
          min={5}
          max={180}
          step={5}
          ariaLabel="Duration in seconds"
          onchange={(v: number) => patch("music", { duration: v })}
          {disabled}
        />
        <span class="field__hint">Clamped to what the provider supports.</span>
      </div>
      <div class="field">
        <span class="field__label" id="media-music-format">Format</span>
        <Select
          items={optional(MUSIC_FORMATS, "Default · mp3")}
          value={[draft.music.format ?? ""]}
          onchange={(v: string[]) =>
            patch("music", { format: pick(v) as MediaDraft["music"]["format"] })}
          ariaLabelledby="media-music-format"
          {disabled}
        />
      </div>
      <div class="field">
        <Input
          label="Genre"
          value={draft.music.genre ?? ""}
          placeholder="ambient, cinematic, lo-fi…"
          maxLength={60}
          oninput={(v: string) => patch("music", { genre: v || undefined })}
          disable={disabled}
        />
      </div>
      <div class="field">
        <Input
          label="Mood"
          value={draft.music.mood ?? ""}
          placeholder="uplifting, tense, calm…"
          maxLength={60}
          oninput={(v: string) => patch("music", { mood: v || undefined })}
          disable={disabled}
        />
      </div>
      <div class="field">
        <span class="field__label"
          >Tempo <span class="field__value"
            >{draft.music.tempo === undefined
              ? "provider default"
              : `${draft.music.tempo} BPM`}</span
          ></span
        >
        <Slider
          value={draft.music.tempo ?? 100}
          min={50}
          max={200}
          step={5}
          ariaLabel="Tempo in BPM"
          onchange={(v: number) => patch("music", { tempo: v })}
          {disabled}
        />
      </div>
    {:else if mode === "avatar"}
      {@render fileField(
        "Portrait",
        draft.avatar.image,
        "image/*",
        "Drop a front-facing portrait here, or choose an image",
        "image",
        () => patch("avatar", { image: undefined }),
      )}
      {@render fileField(
        "Narration audio (optional — otherwise the text above is spoken through TTS)",
        draft.avatar.audio,
        "audio/*",
        "Drop narration audio here to lip-sync to it directly",
        "audio",
        () => patch("avatar", { audio: undefined }),
      )}
      <div class="field">
        <span class="field__label" id="media-quality">Quality</span>
        <Select
          items={optional(AVATAR_QUALITIES, "Provider default")}
          value={[draft.avatar.quality ?? ""]}
          onchange={(v: string[]) =>
            patch("avatar", { quality: pick(v) as MediaDraft["avatar"]["quality"] })}
          ariaLabelledby="media-quality"
          {disabled}
        />
        <span class="field__hint">standard → 720p · hd → 1080p (MuseTalk has one quality)</span>
      </div>
      <div class="field">
        <span class="field__label" id="media-avatar-format">Format</span>
        <Select
          items={optional(AVATAR_FORMATS, "Default · mp4")}
          value={[draft.avatar.format ?? ""]}
          onchange={(v: string[]) =>
            patch("avatar", { format: pick(v) as MediaDraft["avatar"]["format"] })}
          ariaLabelledby="media-avatar-format"
          {disabled}
        />
      </div>
      {#if !draft.avatar.audio}
        <div class="field">
          <Input
            label="Voice"
            value={draft.avatar.voice ?? ""}
            placeholder="TTS voice id (provider default)"
            maxLength={80}
            oninput={(v: string) => patch("avatar", { voice: v || undefined })}
            disable={disabled}
          />
        </div>
        {#if preferences.developerMode}
          <div class="field">
            <Input
              label="TTS provider"
              value={draft.avatar.ttsProvider ?? ""}
              placeholder="openai-tts"
              maxLength={60}
              spellcheck={false}
              oninput={(v: string) => patch("avatar", { ttsProvider: v || undefined })}
              disable={disabled}
            />
          </div>
        {/if}
      {/if}
    {:else if mode === "ppt"}
      <div class="field">
        <span class="field__label">Slides <span class="field__value">{draft.ppt.pages}</span></span>
        <Slider
          value={draft.ppt.pages}
          min={5}
          max={50}
          step={1}
          ariaLabel="Number of slides"
          onchange={(v: number) => patch("ppt", { pages: v })}
          {disabled}
        />
      </div>
      <div class="field">
        <span class="field__label" id="media-theme">Theme</span>
        <Select
          items={optional(PPT_THEMES, "AI will decide")}
          value={[draft.ppt.theme ?? ""]}
          onchange={(v: string[]) => patch("ppt", { theme: pick(v) as MediaDraft["ppt"]["theme"] })}
          ariaLabelledby="media-theme"
          {disabled}
        />
      </div>
      <div class="field">
        <span class="field__label" id="media-audience">Audience</span>
        <Select
          items={optional(PPT_AUDIENCES, "AI will decide")}
          value={[draft.ppt.audience ?? ""]}
          onchange={(v: string[]) =>
            patch("ppt", { audience: pick(v) as MediaDraft["ppt"]["audience"] })}
          ariaLabelledby="media-audience"
          {disabled}
        />
      </div>
      <div class="field">
        <span class="field__label" id="media-tone">Tone</span>
        <Select
          items={optional(PPT_TONES, "AI will decide")}
          value={[draft.ppt.tone ?? ""]}
          onchange={(v: string[]) => patch("ppt", { tone: pick(v) as MediaDraft["ppt"]["tone"] })}
          ariaLabelledby="media-tone"
          {disabled}
        />
      </div>
      <div class="field">
        <span class="field__label" id="media-ppt-aspect">Aspect ratio</span>
        <Select
          items={optional(PPT_ASPECTS, "Default · 16:9")}
          value={[draft.ppt.aspectRatio ?? ""]}
          onchange={(v: string[]) =>
            patch("ppt", { aspectRatio: pick(v) as MediaDraft["ppt"]["aspectRatio"] })}
          ariaLabelledby="media-ppt-aspect"
          {disabled}
        />
      </div>
      <div class="field field--check">
        <Checkbox
          text="Generate AI images for slides"
          checked={draft.ppt.generateAIImages ?? true}
          onclick={(on: boolean) => patch("ppt", { generateAIImages: on })}
          {disabled}
        />
      </div>
    {/if}
  </div>

  {#if fileError}<Notice tone="err">{fileError}</Notice>{/if}
</div>

<style>
  .controls {
    display: grid;
    gap: var(--nl-space-4);
    min-width: 0;
    --select-width: 100%;
    --input-width: 100%;
    --input-container-width: 100%;
    --input-margin: 0;
    --input-container-margin: 0;
    --slider-container-width: 100%;
  }
  .grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(200px, 1fr));
    gap: var(--nl-space-4) var(--nl-space-5);
    align-items: start;
  }
  .field {
    display: grid;
    gap: var(--nl-space-2);
    min-width: 0;
  }
  .field--wide {
    grid-column: 1 / -1;
  }
  .field--check {
    align-self: end;
    padding-bottom: var(--nl-space-2);
    font-size: var(--nl-text-sm);
  }
  .field__label {
    display: flex;
    justify-content: space-between;
    gap: var(--nl-space-2);
    color: var(--nl-ink-2);
    font-size: var(--nl-text-xs);
    font-weight: var(--nl-weight-medium);
  }
  .field__value {
    color: var(--nl-ink);
    font-variant-numeric: tabular-nums;
    text-align: right;
  }
  .field__hint {
    display: flex;
    align-items: center;
    gap: var(--nl-space-2);
    color: var(--nl-ink-3);
    font-size: var(--nl-text-xs);
  }
  .drop {
    --file-input-border: 1.5px dashed var(--nl-line-strong);
    --file-input-radius: var(--nl-radius-md);
    --file-input-background: var(--nl-surface-2);
    --file-input-dragover-background: var(--nl-accent-soft);
    --file-input-dragover-border-color: var(--nl-accent);
    --file-input-padding: 0;
  }
  .drop__inner {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: var(--nl-space-2);
    padding: var(--nl-space-4);
    color: var(--nl-ink-2);
    font-size: var(--nl-text-sm);
    text-align: center;
  }
  .drop__inner--over {
    color: var(--nl-accent);
  }
  .file {
    display: flex;
    align-items: center;
    gap: var(--nl-space-3);
    padding: var(--nl-space-2) var(--nl-space-3);
    border: 1px solid var(--nl-line);
    border-radius: var(--nl-radius-md);
    background: var(--nl-surface-2);
    min-width: 0;
  }
  .file__thumb {
    width: 44px;
    height: 44px;
    object-fit: cover;
    border-radius: var(--nl-radius-sm);
    flex: none;
  }
  .file__icon {
    display: grid;
    place-items: center;
    flex: none;
    width: 32px;
    height: 32px;
    border-radius: var(--nl-radius-sm);
    background: var(--nl-surface);
    color: var(--nl-ink-2);
  }
  .file__main {
    display: grid;
    gap: 2px;
    flex: 1 1 auto;
    min-width: 0;
  }
  .file__name {
    font-size: var(--nl-text-sm);
    font-weight: var(--nl-weight-medium);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .file__meta {
    color: var(--nl-ink-3);
    font-size: var(--nl-text-xs);
  }
  .file__clear {
    display: grid;
    place-items: center;
    width: 28px;
    height: 28px;
    border-radius: var(--nl-radius-sm);
    color: var(--nl-ink-3);
  }
  .file__clear:hover {
    background: var(--nl-surface-3);
    color: var(--nl-ink);
  }
</style>
