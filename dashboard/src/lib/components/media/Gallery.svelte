<script lang="ts">
  import type { DashboardMediaJob } from "@nl-types";
  import AppIcon from "$lib/components/common/AppIcon.svelte";
  import EmptyPanel from "$lib/components/common/EmptyPanel.svelte";
  import { modeMeta } from "./mediaMeta";
  import { formatRelative } from "$lib/utils/format";

  /** Finished jobs as tiles: the image itself, a video's first frame, or a glyph for audio and decks. */
  type Props = {
    jobs: DashboardMediaJob[];
    onopen: (id: string) => void;
  };
  let { jobs, onopen }: Props = $props();

  const done = $derived(jobs.filter((j) => j.status === "done" && j.result));
</script>

{#if done.length === 0}
  <EmptyPanel
    icon="media"
    title="Nothing generated yet"
    body="Finished images, clips, tracks and decks collect here for this sign-in."
  />
{:else}
  <ul class="gallery" aria-label="Finished media">
    {#each done as job (job.id)}
      {@const meta = modeMeta(job.mode)}
      <li class="tile">
        <button class="tile__button" type="button" onclick={() => onopen(job.id)}>
          <span class="tile__media">
            {#if job.mode === "image" && job.result}
              <img src={job.result.url} alt={job.prompt} loading="lazy" />
            {:else if (job.mode === "video" || job.mode === "avatar") && job.result}
              <video src={job.result.url} muted preload="metadata" playsinline></video>
            {:else}
              <span class="tile__glyph"
                ><AppIcon name={job.mode === "music" ? "voice" : "media"} size={24} /></span
              >
            {/if}
          </span>
          <span class="tile__text">
            <span class="tile__prompt">{job.prompt}</span>
            <span class="tile__meta"
              >{meta.label} · {job.provider ?? ""} · {formatRelative(job.createdAt)}</span
            >
          </span>
        </button>
      </li>
    {/each}
  </ul>
{/if}

<style>
  .gallery {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(180px, 1fr));
    gap: var(--nl-space-3);
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .tile {
    min-width: 0;
  }
  .tile__button {
    display: grid;
    gap: var(--nl-space-2);
    width: 100%;
    padding: 0;
    border: 0;
    background: none;
    text-align: left;
    border-radius: var(--nl-radius-md);
  }
  .tile__button:focus-visible {
    outline: 2px solid var(--nl-focus-ring);
    outline-offset: 2px;
  }
  .tile__media {
    display: grid;
    place-items: center;
    aspect-ratio: 4 / 3;
    overflow: hidden;
    border: 1px solid var(--nl-line);
    border-radius: var(--nl-radius-md);
    background: var(--nl-surface-2);
  }
  .tile__media img,
  .tile__media video {
    width: 100%;
    height: 100%;
    object-fit: cover;
    display: block;
  }
  .tile__glyph {
    color: var(--nl-ink-3);
  }
  .tile__text {
    display: grid;
    gap: 2px;
    min-width: 0;
  }
  .tile__prompt {
    color: var(--nl-ink);
    font-size: var(--nl-text-sm);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .tile__meta {
    color: var(--nl-ink-3);
    font-size: var(--nl-text-xs);
  }
</style>
