<script lang="ts">
  /**
   * Dictate — Vaani's Home: one orb, hold to talk, the live text while you speak, then what Vaani
   * wrote with Copy, the settings in effect as chips, recent dictations and the shortcuts.
   * The browser has no global hotkey, so Space on this page (or the button) is the trigger key,
   * and the text is copied to the clipboard instead of typed into another app.
   */
  import { Button, Pill, VoiceOrb } from "@juspay/svelte-ui-components";
  import AppIcon from "$lib/components/common/AppIcon.svelte";
  import EmptyPanel from "$lib/components/common/EmptyPanel.svelte";
  import Notice from "$lib/components/common/Notice.svelte";
  import Panel from "$lib/components/common/Panel.svelte";
  import StatusPill from "$lib/components/common/StatusPill.svelte";
  import { dictation } from "$lib/state/dictation.svelte";
  import DictationResult from "./DictationResult.svelte";
  import { engineInfo, languageName, SCRIPT_POLICIES, targetLabel, WHISTLE_ENGINE } from "./vaani";

  type Props = { ongo: (tab: string) => void };
  let { ongo }: Props = $props();

  let width = $state(1440);
  let holding = $state(false);

  const phase = $derived(dictation.phase);
  const s = $derived(dictation.settings);
  const engine = $derived(engineInfo(dictation.engine));
  const onWhistle = $derived(dictation.engine === WHISTLE_ENGINE);
  const serverDown = $derived(dictation.capsState === "failed" && !onWhistle);
  const live = $derived([dictation.committed, dictation.tail].filter(Boolean).join(" "));
  const listening = $derived(phase === "listening");
  const writing = $derived(phase === "writing");

  const headline = $derived(
    listening ? "Listening…" : writing ? "Writing…" : "Speak anywhere you can type.",
  );
  const orbLabel = $derived.by(() => {
    if (dictation.hint) return dictation.hint;
    const fmt = s.formatting ? ` · ${targetLabel(s.target).toLowerCase()}` : "";
    if (listening)
      return dictation.handsFree ? `Hands-free · Space to finish${fmt}` : `Listening${fmt}`;
    if (writing)
      return s.formatting
        ? `Writing · formatting for ${s.appName || targetLabel(s.target)}`
        : "Writing · cleaning up";
    return "";
  });

  const status = $derived.by(
    (): { tone: "ok" | "warn" | "err" | "live" | "neutral"; label: string; detail?: string } => {
      if (listening)
        return { tone: "live", label: dictation.handsFree ? "Hands-free" : "Listening" };
      if (writing) return { tone: "live", label: "Writing" };
      if (onWhistle) {
        if (dictation.whistleStatus === "ready")
          return { tone: "ok", label: "Ready", detail: "on this device" };
        if (dictation.whistleStatus === "failed") return { tone: "err", label: "Whistle failed" };
        return { tone: "warn", label: "Loading Whistle", detail: "17 MB, once" };
      }
      if (dictation.capsState === "loading" || dictation.capsState === "idle")
        return { tone: "neutral", label: "Checking the server" };
      if (dictation.capsState === "failed") return { tone: "err", label: "Server unreachable" };
      return { tone: "ok", label: "Ready" };
    },
  );

  const orbHeight = $derived(width < 640 ? 220 : 320);

  function typingTarget(target: EventTarget | null): boolean {
    if (!(target instanceof HTMLElement)) return false;
    if (target.isContentEditable) return true;
    if (target.closest("[role='dialog'], [role='listbox'], [role='menu']")) return true;
    const tag = target.tagName;
    return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
  }

  function onkeydown(e: KeyboardEvent): void {
    if (e.key === "Escape") {
      if (dictation.phase === "listening" || dictation.phase === "writing") {
        e.preventDefault();
        dictation.escape();
      }
      return;
    }
    if (e.code !== "Space" || e.ctrlKey || e.metaKey || e.altKey || typingTarget(e.target)) return;
    e.preventDefault();
    if (e.repeat) return;
    dictation.keyDown();
  }

  function onkeyup(e: KeyboardEvent): void {
    if (e.code !== "Space" || typingTarget(e.target)) return;
    e.preventDefault();
    dictation.keyUp();
  }

  function press(): void {
    if (holding || writing) return;
    holding = true;
    dictation.keyDown();
  }

  function release(): void {
    if (!holding) return;
    holding = false;
    dictation.keyUp();
  }

  function touchStart(e: TouchEvent): void {
    e.preventDefault();
    press();
  }

  function touchEnd(e: TouchEvent): void {
    e.preventDefault();
    release();
  }

  function relative(at: number): string {
    const diff = Math.round((Date.now() - at) / 1000);
    if (diff < 60) return "just now";
    if (diff < 3600) return `${Math.round(diff / 60)} min ago`;
    if (diff < 86_400) return `${Math.round(diff / 3600)} h ago`;
    return new Date(at).toLocaleDateString();
  }
</script>

<svelte:window bind:innerWidth={width} {onkeydown} {onkeyup} />

<div class="dictate">
  <section class="hero" aria-label="Dictation">
    <div class="hero__top">
      <StatusPill
        tone={status.tone}
        label={status.label}
        detail={status.detail}
        pulse={listening || writing}
      />
      <div class="chips" aria-label="Settings in effect">
        <Pill
          as="button"
          text={engine.label}
          tone={onWhistle ? "muted" : "accent"}
          title="Speech engine — change in Settings"
          onclick={() => ongo("settings")}
        />
        <Pill
          as="button"
          text={SCRIPT_POLICIES.find((p) => p.id === s.script)?.title ?? ""}
          tone="muted"
          title="How Indian languages are written"
          onclick={() => ongo("settings")}
        />
        <Pill
          as="button"
          text={s.formatting
            ? `${targetLabel(s.target)}${s.smartFormat ? " · by meaning" : ""}`
            : "Plain text"}
          tone="muted"
          title="Formatting target"
          onclick={() => ongo("settings")}
        />
        <Pill
          as="button"
          text={s.language ? languageName(s.language) : "Any language"}
          tone="muted"
          title="Language"
          onclick={() => ongo("settings")}
        />
        {#if dictation.dictionary.length}
          <Pill
            as="button"
            text={`${dictation.dictionary.length} term${dictation.dictionary.length === 1 ? "" : "s"}`}
            tone="muted"
            title="Dictionary"
            onclick={() => ongo("dictionary")}
          />
        {/if}
      </div>
    </div>

    <div class="orb" class:orb--live={listening}>
      <VoiceOrb
        variant={listening ? "listening" : "idle"}
        analyser={dictation.analyser}
        height={orbHeight}
        radius={width < 640 ? 84 : 120}
        particleCount={width < 640 ? 600 : 900}
        interactive={false}
        sensitivity={1.4}
        persistKey="nl-voice-dictate"
        statusLabels={{ idle: "Not listening", listening: "Listening" }}
      />
    </div>

    <div class="hero__text" aria-live="polite">
      <h2 class="headline">{headline}</h2>
      {#if (listening || writing) && live}
        <p class="live">
          <span>{dictation.committed}</span>
          {#if dictation.tail}<span class="tail"> {dictation.tail}</span>{/if}
        </p>
      {:else if listening || writing}
        <p class="sub">{orbLabel}</p>
      {:else}
        <p class="sub">
          Hold Space, speak in any mix of languages, let go. The text is copied, ready to paste
          anywhere.
        </p>
      {/if}
      {#if (listening || writing) && live && orbLabel}<p class="orb-label">{orbLabel}</p>{/if}
    </div>

    <div class="controls">
      <Button
        variant="primary"
        size="lg"
        text={listening && !dictation.handsFree
          ? "Release to finish"
          : writing
            ? "Writing…"
            : "Hold to talk"}
        disabled={writing || (listening && dictation.handsFree)}
        ariaLabel="Hold to talk"
        ariaPressed={holding}
        onmousedown={press}
        onmouseup={release}
        onmouseleave={release}
        ontouchstart={touchStart}
        ontouchend={touchEnd}
        testId="hold-to-talk"
      >
        {#snippet icon()}<AppIcon name="voice" size={18} />{/snippet}
      </Button>
      <Button
        variant={listening && dictation.handsFree ? "primary" : "secondary"}
        size="lg"
        text={listening && dictation.handsFree ? "Finish" : "Hands-free"}
        disabled={writing || (listening && !dictation.handsFree)}
        onclick={() => dictation.toggleHandsFree()}
        testId="hands-free"
      >
        {#snippet icon()}<AppIcon
            name={listening && dictation.handsFree ? "stop" : "play"}
            size={16}
          />{/snippet}
      </Button>
      {#if listening || writing}
        <Button
          variant="ghost"
          size="lg"
          text="Cancel"
          onclick={() => dictation.cancel(false)}
          testId="cancel"
        />
      {/if}
    </div>
    <p class="keys">
      Hold <kbd>Space</kbd> to dictate{s.doubleTapHandsFree ? " · double-tap for hands-free" : ""}
      · <kbd>Esc</kbd> cancels
    </p>
  </section>

  {#if serverDown && dictation.capsProblem}
    <Notice tone="err" title={dictation.capsProblem.title}>
      {dictation.capsProblem.message}
      {#snippet action()}
        <span class="actions">
          <Button
            variant="secondary"
            size="sm"
            text="Use Whistle"
            onclick={() => dictation.useWhistle()}
          />
          <Button
            variant="ghost"
            size="sm"
            text="Check again"
            onclick={() => void dictation.loadCapabilities()}
          />
        </span>
      {/snippet}
    </Notice>
  {/if}

  {#if dictation.problem}
    {@const p = dictation.problem}
    <Notice tone={p.tone} title={p.title}>
      {p.message}
      {#snippet action()}
        <span class="actions">
          {#if p.kind === "unreachable" && !onWhistle}
            <Button
              variant="secondary"
              size="sm"
              text="Use Whistle"
              onclick={() => dictation.useWhistle()}
            />
          {/if}
          {#if (p.kind === "unreachable" || p.kind === "engine" || p.kind === "rateLimited") && dictation.current?.outcome === "failed"}
            <Button
              variant="secondary"
              size="sm"
              text="Open History"
              onclick={() => ongo("history")}
            />
          {/if}
          {#if p.kind === "whistle" || p.kind === "engine"}
            <Button variant="ghost" size="sm" text="Settings" onclick={() => ongo("settings")} />
          {/if}
          {#if p.kind === "unauthorized"}
            <Button variant="secondary" size="sm" text="Sign in" href="/login" />
          {/if}
          {#if phase !== "listening" && phase !== "writing"}
            <Button
              variant="ghost"
              size="sm"
              text="Dismiss"
              onclick={() => dictation.dismissProblem()}
            />
          {/if}
        </span>
      {/snippet}
    </Notice>
  {/if}

  {#if dictation.storageNote}
    <Notice tone="warn" title="Not saved.">{dictation.storageNote}</Notice>
  {/if}

  <div class="grid">
    <Panel
      title="Last dictation"
      hint={dictation.current ? relative(dictation.current.date) : undefined}
    >
      {#if dictation.current && dictation.current.outcome !== "failed"}
        <DictationResult d={dictation.current} />
      {:else if dictation.current}
        <div class="failed">
          <p>{dictation.current.note ?? "Could not transcribe."}</p>
          {#if dictation.current.audioId}
            <Button
              variant="secondary"
              size="sm"
              text={dictation.retrying.has(dictation.current.id) ? "Retrying…" : "Try again"}
              loading={dictation.retrying.has(dictation.current.id)}
              onclick={() => dictation.current && void dictation.retry(dictation.current)}
            />
          {/if}
        </div>
      {:else}
        <EmptyPanel
          icon="voice"
          title="Nothing dictated yet"
          body="Hold Space or the button above and speak Hindi, English or both. What you said and what Vaani wrote land here."
        />
      {/if}
    </Panel>

    <div class="side">
      <div class="stats" aria-label="Your dictation">
        <div><b>{dictation.stats.wordsToday}</b><span>words today</span></div>
        <div><b>{dictation.stats.totalWords}</b><span>words dictated</span></div>
        <div><b>{dictation.stats.wpm ?? "–"}</b><span>words a minute</span></div>
        <div>
          <b
            >{dictation.stats.median !== null
              ? `${(dictation.stats.median / 1000).toFixed(1)}s`
              : "–"}</b
          ><span>typical wait</span>
        </div>
      </div>

      <Panel title="Recent">
        {#snippet actions()}<a
            href="?tab=history"
            onclick={(e) => {
              e.preventDefault();
              ongo("history");
            }}>All history</a
          >{/snippet}
        {#if dictation.recent.length}
          <ul class="recent">
            {#each dictation.recent as d (d.id)}
              <li>
                <p>{d.text}</p>
                <span>{relative(d.date)}{d.language ? ` · ${languageName(d.language)}` : ""}</span>
              </li>
            {/each}
          </ul>
        {:else}
          <p class="quiet">Your dictations will show up here.</p>
        {/if}
      </Panel>

      <Panel title="Shortcuts">
        <dl class="shortcuts">
          <dt><kbd>Space</kbd></dt>
          <dd>Hold to dictate</dd>
          {#if s.doubleTapHandsFree}<dt><kbd>Space</kbd> <kbd>Space</kbd></dt>
            <dd>Double-tap for hands-free</dd>{/if}
          <dt><kbd>Space</kbd></dt>
          <dd>Finish hands-free</dd>
          <dt><kbd>Esc</kbd></dt>
          <dd>Cancel</dd>
        </dl>
      </Panel>
    </div>
  </div>
</div>

<style>
  .dictate {
    display: grid;
    gap: var(--nl-space-5);
  }
  .hero {
    display: grid;
    justify-items: center;
    gap: var(--nl-space-3);
    padding: var(--nl-space-5);
    background: var(--nl-surface);
    border: 1px solid var(--nl-line);
    border-radius: var(--nl-radius-xl);
    box-shadow: var(--nl-shadow-1);
    min-width: 0;
  }
  .hero__top {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: var(--nl-space-2) var(--nl-space-4);
    width: 100%;
  }
  .chips {
    display: flex;
    flex-wrap: wrap;
    gap: var(--nl-space-2);
  }
  .orb {
    width: 100%;
    max-width: 560px;
    overflow: hidden;
  }
  .hero__text {
    display: grid;
    justify-items: center;
    gap: var(--nl-space-2);
    text-align: center;
    max-width: 68ch;
    min-height: 5.5em;
  }
  .headline {
    font-size: var(--nl-text-2xl);
    letter-spacing: var(--nl-tracking-display);
  }
  .sub,
  .orb-label {
    color: var(--nl-ink-2);
    font-size: var(--nl-text-sm);
  }
  .orb-label {
    color: var(--nl-ink-3);
    font-size: var(--nl-text-xs);
  }
  .live {
    font-size: var(--nl-text-lg);
    color: var(--nl-ink);
    overflow-wrap: anywhere;
    max-width: none;
  }
  .tail {
    color: var(--nl-ink-3);
  }
  .controls {
    display: flex;
    flex-wrap: wrap;
    justify-content: center;
    gap: var(--nl-space-2);
    user-select: none;
    touch-action: none;
  }
  .keys {
    font-size: var(--nl-text-xs);
    color: var(--nl-ink-3);
    text-align: center;
  }
  kbd {
    font-family: var(--nl-font-mono);
    font-size: var(--nl-text-2xs);
    padding: 1px var(--nl-space-1);
    border: 1px solid var(--nl-line-strong);
    border-radius: var(--nl-radius-xs);
    background: var(--nl-surface-2);
    color: var(--nl-ink-2);
  }
  .actions {
    display: inline-flex;
    flex-wrap: wrap;
    gap: var(--nl-space-2);
  }
  .grid {
    display: grid;
    grid-template-columns: minmax(0, 1fr) minmax(280px, 360px);
    gap: var(--nl-space-5);
    align-items: start;
  }
  .side {
    display: grid;
    gap: var(--nl-space-5);
    min-width: 0;
  }
  .stats {
    display: grid;
    grid-template-columns: 1fr 1fr;
    background: var(--nl-surface);
    border: 1px solid var(--nl-line);
    border-radius: var(--nl-radius-lg);
    box-shadow: var(--nl-shadow-1);
  }
  .stats div {
    display: grid;
    justify-items: center;
    gap: 2px;
    padding: var(--nl-space-3);
  }
  .stats div:nth-child(odd) {
    border-right: 1px solid var(--nl-line);
  }
  .stats div:nth-child(-n + 2) {
    border-bottom: 1px solid var(--nl-line);
  }
  .stats b {
    font-size: var(--nl-text-lg);
    font-weight: var(--nl-weight-semibold);
    font-variant-numeric: tabular-nums;
  }
  .stats span {
    font-size: var(--nl-text-2xs);
    color: var(--nl-ink-3);
  }
  .recent {
    list-style: none;
    margin: 0;
    padding: 0;
    display: grid;
    gap: var(--nl-space-3);
  }
  .recent p {
    font-size: var(--nl-text-sm);
    display: -webkit-box;
    -webkit-line-clamp: 2;
    line-clamp: 2;
    -webkit-box-orient: vertical;
    overflow: hidden;
    overflow-wrap: anywhere;
  }
  .recent span,
  .quiet {
    font-size: var(--nl-text-xs);
    color: var(--nl-ink-3);
  }
  .shortcuts {
    display: grid;
    grid-template-columns: max-content 1fr;
    gap: var(--nl-space-2) var(--nl-space-4);
    margin: 0;
    font-size: var(--nl-text-sm);
  }
  .shortcuts dd {
    margin: 0;
    color: var(--nl-ink-2);
  }
  .failed {
    display: grid;
    gap: var(--nl-space-3);
    justify-items: start;
    color: var(--nl-err-ink);
    font-size: var(--nl-text-sm);
  }
  @media (max-width: 1100px) {
    .grid {
      grid-template-columns: minmax(0, 1fr);
    }
  }
  @media (max-width: 640px) {
    .hero {
      padding: var(--nl-space-4) var(--nl-space-3);
    }
    .hero__top {
      justify-content: center;
    }
    .chips {
      justify-content: center;
    }
    .headline {
      font-size: var(--nl-text-xl);
    }
  }
</style>
