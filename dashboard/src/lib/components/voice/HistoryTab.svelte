<script lang="ts">
  /**
   * History — everything you dictated, with what you said next to what Vaani wrote (Vaani's
   * HistoryView). Each row plays its recording, copies its text, retries through
   * `POST /api/agent/transcribe` with today's `transcriptionConfig`, or is deleted.
   */
  import { onDestroy } from "svelte";
  import { Button, Input } from "@juspay/svelte-ui-components";
  import AppIcon from "$lib/components/common/AppIcon.svelte";
  import EmptyPanel from "$lib/components/common/EmptyPanel.svelte";
  import Notice from "$lib/components/common/Notice.svelte";
  import { dictation } from "$lib/state/dictation.svelte";
  import { engineInfo, languageName, targetLabel, type Dictation } from "./vaani";

  type Props = { ongo: (tab: string) => void };
  let { ongo }: Props = $props();

  const PAGE = 60;
  let query = $state("");
  let shown = $state(PAGE);
  let confirmClear = $state(false);
  let playing = $state<string | null>(null);
  let playError = $state<string | null>(null);
  let copiedId = $state<string | null>(null);
  let player: HTMLAudioElement | null = null;
  let playerUrl: string | null = null;

  const items = $derived.by(() => {
    const q = query.trim().toLowerCase();
    const all = dictation.history;
    return q
      ? all.filter(
          (d) =>
            d.text.toLowerCase().includes(q) ||
            d.raw.toLowerCase().includes(q) ||
            (d.fileName ?? "").toLowerCase().includes(q),
        )
      : all;
  });

  const days = $derived.by(() => {
    const groups: Array<[string, Dictation[]]> = [];
    for (const d of items.slice(0, shown)) {
      const key = new Date(d.date).toDateString();
      const last = groups[groups.length - 1];
      if (last && last[0] === key) last[1].push(d);
      else groups.push([key, [d]]);
    }
    const today = new Date().toDateString();
    const yesterday = new Date(Date.now() - 86_400_000).toDateString();
    return groups.map(([key, list]) => ({
      key,
      name:
        key === today
          ? "Today"
          : key === yesterday
            ? "Yesterday"
            : new Date(list[0]!.date).toLocaleDateString([], {
                weekday: "long",
                day: "numeric",
                month: "long",
              }),
      list,
    }));
  });

  function stopPlayback(): void {
    player?.pause();
    player = null;
    if (playerUrl) URL.revokeObjectURL(playerUrl);
    playerUrl = null;
    playing = null;
  }

  async function play(d: Dictation): Promise<void> {
    if (playing === d.id) {
      stopPlayback();
      return;
    }
    stopPlayback();
    playError = null;
    const blob = await dictation.recording(d);
    if (!blob) {
      playError =
        "That recording is no longer kept in this browser (the 50 MB store drops the oldest first).";
      return;
    }
    playerUrl = URL.createObjectURL(blob);
    player = new Audio(playerUrl);
    player.onended = () => stopPlayback();
    playing = d.id;
    try {
      await player.play();
    } catch {
      playError = "The browser would not play the recording.";
      stopPlayback();
    }
  }

  async function copyText(d: Dictation): Promise<void> {
    try {
      await navigator.clipboard.writeText(d.text);
      copiedId = d.id;
      setTimeout(() => {
        if (copiedId === d.id) copiedId = null;
      }, 1200);
    } catch {
      playError = "The clipboard is not available here; select the text instead.";
    }
  }

  function meta(d: Dictation): string {
    const parts = [new Date(d.date).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })];
    if (d.fileName) parts.push(d.fileName);
    if (d.app) parts.push(d.app);
    if (d.language) parts.push(languageName(d.language));
    if (d.engine) parts.push(engineInfo(d.engine).label);
    if (d.target) {
      const n = d.commandsApplied ?? 0;
      parts.push(
        targetLabel(d.target).toLowerCase() + (n > 0 ? ` · ${n} command${n === 1 ? "" : "s"}` : ""),
      );
    }
    if (d.seconds > 0) parts.push(`${d.seconds.toFixed(1)} s spoken`);
    if (typeof d.latencyMs === "number")
      parts.push(`ready in ${(d.latencyMs / 1000).toFixed(1)} s`);
    if (d.outcome === "copied") parts.push("copied");
    if (d.note && d.outcome !== "failed") parts.push(d.note);
    return parts.join("  ·  ");
  }

  function clearAll(): void {
    if (!confirmClear) {
      confirmClear = true;
      setTimeout(() => (confirmClear = false), 4000);
      return;
    }
    stopPlayback();
    dictation.clearHistory();
    confirmClear = false;
  }

  onDestroy(stopPlayback);
</script>

<div class="history">
  <div class="bar">
    <div class="search">
      <Input
        bind:value={query}
        placeholder="Search your dictations"
        ariaLabel="Search your dictations"
        oninput={() => (shown = PAGE)}
      />
    </div>
    <span class="count"
      >{dictation.history.length} dictation{dictation.history.length === 1 ? "" : "s"}</span
    >
    {#if dictation.history.length}
      <Button
        variant={confirmClear ? "destructive" : "ghost"}
        size="sm"
        text={confirmClear ? "Clear all, with recordings?" : "Clear history"}
        onclick={clearAll}
      />
    {/if}
  </div>

  {#if playError}
    <Notice tone="warn" title="Can't play.">{playError}</Notice>
  {/if}

  {#if !dictation.history.length}
    <div class="panel">
      <EmptyPanel
        icon="voice"
        title="Nothing dictated yet"
        body="Hold Space on Dictate and speak. Every dictation lands here, with its recording."
      >
        {#snippet action()}<Button
            variant="secondary"
            size="sm"
            text="Dictate"
            onclick={() => ongo("dictate")}
          />{/snippet}
      </EmptyPanel>
    </div>
  {:else if !items.length}
    <div class="panel">
      <EmptyPanel
        icon="search"
        title="No match"
        body={`No dictation contains "${query.trim()}".`}
      />
    </div>
  {:else}
    {#each days as day (day.key)}
      <section class="day">
        <h3>{day.name}</h3>
        <ul class="rows">
          {#each day.list as d (d.id)}
            {@const kept = !!d.audioId && dictation.kept.has(d.audioId)}
            {@const busy = dictation.retrying.has(d.id)}
            <li class="row" class:row--failed={d.outcome === "failed"}>
              {#if d.outcome === "failed"}
                <p class="fail">{d.note ?? "Could not transcribe."}</p>
              {:else}
                <div class="pair">
                  <div>
                    <span class="label">What you said</span>
                    <p class="said">{d.raw || "—"}</p>
                  </div>
                  <div>
                    <span class="label">What Vaani wrote</span>
                    <p class="wrote">{d.text}</p>
                  </div>
                </div>
                {#if d.decisions?.length}
                  <p class="dec">
                    {#each d.decisions as x, i (i)}
                      <span class:dec--kept={x.choice !== "term"}>
                        {x.choice === "term" ? `“${x.heard}” → ${x.term}` : `kept “${x.heard}”`}
                      </span>
                    {/each}
                  </p>
                {/if}
                {#if d.steps?.length}<p class="steps">Correction: {d.steps.join(" · ")}</p>{/if}
              {/if}
              <div class="foot">
                <span class="meta">{meta(d)}</span>
                <span class="tools">
                  {#if kept}
                    <Button
                      variant="ghost"
                      size="sm"
                      iconOnly
                      ariaLabel={playing === d.id ? "Stop the recording" : "Play the recording"}
                      title={playing === d.id ? "Stop" : "Play the recording"}
                      onclick={() => void play(d)}
                    >
                      {#snippet icon()}<AppIcon
                          name={playing === d.id ? "stop" : "play"}
                          size={15}
                        />{/snippet}
                    </Button>
                  {/if}
                  {#if d.outcome !== "failed"}
                    <Button
                      variant="ghost"
                      size="sm"
                      iconOnly
                      ariaLabel="Copy the text"
                      title={copiedId === d.id ? "Copied" : "Copy"}
                      onclick={() => void copyText(d)}
                    >
                      {#snippet icon()}<AppIcon
                          name={copiedId === d.id ? "check" : "copy"}
                          size={15}
                        />{/snippet}
                    </Button>
                  {/if}
                  {#if kept}
                    <Button
                      variant={d.outcome === "failed" ? "secondary" : "ghost"}
                      size="sm"
                      text={busy ? "Retrying…" : d.outcome === "failed" ? "Try again" : "Retry"}
                      loading={busy}
                      disabled={busy}
                      title="Transcribe this recording again with today's settings"
                      onclick={() => void dictation.retry(d)}
                    />
                  {/if}
                  <Button
                    variant="ghost"
                    size="sm"
                    iconOnly
                    ariaLabel="Delete this dictation"
                    title="Delete"
                    onclick={() => dictation.deleteDictations([d.id])}
                  >
                    {#snippet icon()}<AppIcon name="trash" size={15} />{/snippet}
                  </Button>
                </span>
              </div>
            </li>
          {/each}
        </ul>
      </section>
    {/each}
    {#if items.length > shown}
      <div class="more">
        <Button
          variant="secondary"
          size="sm"
          text={`Show ${Math.min(PAGE, items.length - shown)} more`}
          onclick={() => (shown += PAGE)}
        />
      </div>
    {/if}
  {/if}
  <span class="sr-only" role="status">{copiedId ? "Copied to the clipboard" : ""}</span>
</div>

<style>
  .history {
    display: grid;
    gap: var(--nl-space-5);
  }
  .bar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--nl-space-3);
  }
  .search {
    flex: 1 1 280px;
    max-width: 420px;
    --input-width: 100%;
    --input-margin: 0;
  }
  .count {
    font-size: var(--nl-text-xs);
    color: var(--nl-ink-3);
    margin-left: auto;
  }
  .panel {
    background: var(--nl-surface);
    border: 1px solid var(--nl-line);
    border-radius: var(--nl-radius-lg);
  }
  .day {
    display: grid;
    gap: var(--nl-space-2);
  }
  .day h3 {
    font-size: var(--nl-text-xs);
    font-weight: var(--nl-weight-semibold);
    color: var(--nl-ink-3);
  }
  .rows {
    list-style: none;
    margin: 0;
    padding: 0;
    background: var(--nl-surface);
    border: 1px solid var(--nl-line);
    border-radius: var(--nl-radius-lg);
    box-shadow: var(--nl-shadow-1);
  }
  .row {
    display: grid;
    gap: var(--nl-space-2);
    padding: var(--nl-space-4);
    border-top: 1px solid var(--nl-line);
    min-width: 0;
  }
  .row:first-child {
    border-top: 0;
  }
  .pair {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: var(--nl-space-4);
  }
  .pair > div {
    display: grid;
    gap: 2px;
    align-content: start;
    min-width: 0;
  }
  .label {
    font-size: var(--nl-text-2xs);
    color: var(--nl-ink-3);
    text-transform: uppercase;
    letter-spacing: var(--nl-tracking-caps);
  }
  .said {
    font-size: var(--nl-text-sm);
    color: var(--nl-ink-2);
    overflow-wrap: anywhere;
    max-width: none;
  }
  .wrote {
    font-size: var(--nl-text-sm);
    color: var(--nl-ink);
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    max-width: none;
  }
  .fail {
    font-size: var(--nl-text-sm);
    color: var(--nl-err-ink);
    max-width: none;
  }
  .dec {
    display: flex;
    flex-wrap: wrap;
    gap: var(--nl-space-2);
    font-size: var(--nl-text-xs);
  }
  .dec span {
    padding: 1px var(--nl-space-2);
    border-radius: var(--nl-radius-pill);
    background: var(--nl-ok-soft);
    color: var(--nl-ok-ink);
  }
  .dec span.dec--kept {
    background: var(--nl-neutral-soft);
    color: var(--nl-neutral-ink);
  }
  .steps {
    font-size: var(--nl-text-xs);
    color: var(--nl-ink-3);
    max-width: none;
  }
  .foot {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: var(--nl-space-2);
  }
  .meta {
    flex: 1 1 240px;
    min-width: 0;
    font-size: var(--nl-text-xs);
    color: var(--nl-ink-3);
  }
  .tools {
    display: inline-flex;
    align-items: center;
    gap: var(--nl-space-1);
    margin-left: auto;
  }
  .more {
    display: flex;
    justify-content: center;
  }
  @media (max-width: 640px) {
    .pair {
      grid-template-columns: 1fr;
      gap: var(--nl-space-2);
    }
    .count {
      margin-left: 0;
    }
  }
</style>
