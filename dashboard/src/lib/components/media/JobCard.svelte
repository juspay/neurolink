<script lang="ts">
  import { Button, MediaPlayer, Progress } from "@juspay/svelte-ui-components";
  import type { DashboardMediaJob } from "@nl-types";
  import AppIcon from "$lib/components/common/AppIcon.svelte";
  import Notice from "$lib/components/common/Notice.svelte";
  import RawJson from "$lib/components/common/RawJson.svelte";
  import StatusPill from "$lib/components/common/StatusPill.svelte";
  import { modeMeta, statusLabel, statusTone } from "./mediaMeta";
  import { formatBytes, formatDuration, formatMs, formatRelative } from "$lib/utils/format";
  import { preferences } from "$lib/state/preferences.svelte";

  /**
   * One generation job: what was asked, where it is (queued → running → done | failed, with the
   * handler's progress when it reports one), and the result as the browser can show it — an image or
   * video in the player, audio in a native control, a deck as a download.
   */
  type Props = {
    job: DashboardMediaJob;
    onremove?: (id: string) => void;
  };
  let { job, onremove }: Props = $props();

  const meta = $derived(modeMeta(job.mode));
  const inFlight = $derived(job.status === "queued" || job.status === "running");
  const facts = $derived(
    [
      job.provider,
      job.model,
      job.result?.width && job.result.height ? `${job.result.width}×${job.result.height}` : "",
      job.result?.duration !== undefined ? formatDuration(job.result.duration) : "",
      job.result?.slides !== undefined ? `${job.result.slides} slides` : "",
      job.result?.size !== undefined ? formatBytes(job.result.size) : "",
      job.latencyMs !== undefined ? formatMs(job.latencyMs) : "",
    ].filter(Boolean),
  );
</script>

<article class="job" aria-busy={inFlight}>
  <header class="job__head">
    <span class="job__mode"><AppIcon name="media" size={14} />{meta.label}</span>
    <p class="job__prompt" title={job.prompt}>{job.prompt}</p>
    <StatusPill tone={statusTone(job.status)} label={statusLabel(job.status)} pulse={inFlight} />
  </header>

  {#if inFlight}
    <div class="job__progress">
      <Progress
        value={job.progress ?? -1}
        ariaLabel="{meta.label} generation progress"
        showLabel={job.progress !== undefined}
      />
      <span class="job__note">
        {job.status === "queued"
          ? "Waiting for the handler to accept the job."
          : `${job.provider ?? "The provider"} is rendering — long jobs poll up to 5 minutes.`}
      </span>
    </div>
  {:else if job.status === "failed"}
    <Notice tone="err" title="Generation failed."
      >{job.error ?? "The handler gave no reason."}</Notice
    >
  {:else if job.result}
    <div class="job__result">
      {#if job.mode === "image"}
        <div class="job__media">
          <MediaPlayer src={job.result.url} type="image" alt={job.prompt} />
        </div>
      {:else if job.mode === "video" || job.mode === "avatar"}
        <div class="job__media">
          <MediaPlayer
            src={job.result.url}
            type="video"
            ariaLabel="{meta.label} result"
            autoplay={false}
            controls={true}
            muted={false}
          />
        </div>
      {:else if job.mode === "music"}
        <audio class="job__audio" controls src={job.result.url} preload="metadata">
          Your browser cannot play this audio.
        </audio>
      {:else if job.mode === "ppt"}
        <div class="job__deck">
          <span class="job__deck-icon"><AppIcon name="media" size={22} /></span>
          <span class="job__deck-main">
            <span class="job__deck-name">{job.result.fileName}</span>
            <span class="job__deck-meta">
              {#if job.result.metadata}
                {Object.entries(job.result.metadata)
                  .map(([k, v]) => `${k} ${v}`)
                  .join(" · ")}
              {/if}
            </span>
          </span>
        </div>
      {/if}
      {#if job.result.metadata?.note}
        <span class="job__note">{job.result.metadata.note}</span>
      {/if}
    </div>
  {/if}

  <footer class="job__foot">
    <span class="job__facts">
      {#each facts as fact, i (i)}<span>{fact}</span>{/each}
      <span class="job__dim">{formatRelative(job.createdAt)}</span>
    </span>
    <span class="job__actions">
      {#if job.result}
        <Button
          text="Download"
          variant="secondary"
          size="sm"
          href={job.result.url}
          target="_blank"
          rel="noopener"
        />
      {/if}
      {#if onremove && !inFlight}
        <Button
          text="Remove"
          variant="ghost"
          size="sm"
          onclick={() => onremove?.(job.id)}
          ariaLabel="Remove this job from the list"
        />
      {/if}
    </span>
  </footer>

  {#if preferences.developerMode}
    <div class="job__raw"><RawJson label="job" value={job} /></div>
  {/if}
</article>

<style>
  .job {
    display: grid;
    gap: var(--nl-space-3);
    padding: var(--nl-space-4);
    border: 1px solid var(--nl-line);
    border-radius: var(--nl-radius-lg);
    background: var(--nl-surface);
    min-width: 0;
  }
  .job__head {
    display: flex;
    align-items: center;
    gap: var(--nl-space-3);
    min-width: 0;
  }
  .job__mode {
    display: inline-flex;
    align-items: center;
    gap: var(--nl-space-1);
    flex: none;
    color: var(--nl-ink-2);
    font-size: var(--nl-text-xs);
    font-weight: var(--nl-weight-medium);
  }
  .job__prompt {
    flex: 1 1 auto;
    min-width: 0;
    margin: 0;
    max-width: none;
    color: var(--nl-ink);
    font-size: var(--nl-text-sm);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .job__progress {
    display: grid;
    gap: var(--nl-space-2);
    --progress-container-width: 100%;
    --progress-track-height: 6px;
    --progress-track-background: var(--nl-surface-3);
    --progress-bar-background: var(--nl-accent);
  }
  .job__note {
    color: var(--nl-ink-3);
    font-size: var(--nl-text-xs);
  }
  .job__result {
    display: grid;
    gap: var(--nl-space-2);
    min-width: 0;
  }
  .job__media {
    max-width: 560px;
    --media-player-width: 100%;
    --media-player-height: auto;
    --media-player-media-height: auto;
    --media-player-media-width: 100%;
    --media-player-border-radius: var(--nl-radius-md);
    --media-player-background: var(--nl-surface-2);
  }
  .job__audio {
    width: 100%;
    max-width: 560px;
  }
  .job__deck {
    display: flex;
    align-items: center;
    gap: var(--nl-space-3);
    padding: var(--nl-space-3) var(--nl-space-4);
    border: 1px solid var(--nl-line);
    border-radius: var(--nl-radius-md);
    background: var(--nl-surface-2);
    max-width: 560px;
    min-width: 0;
  }
  .job__deck-icon {
    display: grid;
    place-items: center;
    flex: none;
    width: 40px;
    height: 40px;
    border-radius: var(--nl-radius-sm);
    background: var(--nl-surface);
    color: var(--nl-accent);
  }
  .job__deck-main {
    display: grid;
    gap: 2px;
    min-width: 0;
  }
  .job__deck-name {
    font-size: var(--nl-text-sm);
    font-weight: var(--nl-weight-medium);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .job__deck-meta {
    color: var(--nl-ink-3);
    font-size: var(--nl-text-xs);
  }
  .job__foot {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: var(--nl-space-2) var(--nl-space-3);
  }
  .job__facts {
    display: flex;
    flex-wrap: wrap;
    gap: var(--nl-space-1) var(--nl-space-3);
    color: var(--nl-ink-2);
    font-size: var(--nl-text-xs);
    font-variant-numeric: tabular-nums;
  }
  .job__dim {
    color: var(--nl-ink-3);
  }
  .job__actions {
    display: flex;
    gap: var(--nl-space-2);
    margin-left: auto;
  }
  .job__raw {
    padding-top: var(--nl-space-3);
    border-top: 1px solid var(--nl-line);
  }
</style>
