<script lang="ts">
  import { onMount } from "svelte";
  import { SvelteMap } from "svelte/reactivity";
  import { Button, Input, Shimmer, Tabs } from "@juspay/svelte-ui-components";
  import type {
    DashboardMediaJob,
    DashboardMediaMode,
    DashboardMediaProviderInfo,
  } from "@nl-types";
  import EmptyPanel from "$lib/components/common/EmptyPanel.svelte";
  import Notice from "$lib/components/common/Notice.svelte";
  import PageHeader from "$lib/components/common/PageHeader.svelte";
  import Panel from "$lib/components/common/Panel.svelte";
  import ShowAsCode from "$lib/components/common/ShowAsCode.svelte";
  import Gallery from "$lib/components/media/Gallery.svelte";
  import LoadMore from "$lib/components/common/LoadMore.svelte";
  import JobCard from "$lib/components/media/JobCard.svelte";
  import ModeControls from "$lib/components/media/ModeControls.svelte";
  import { describeError, isRouteMissing } from "$lib/api";
  import NotOnServer from "$lib/components/common/NotOnServer.svelte";
  import { media as mediaApi } from "$lib/api/media";
  import { mediaCliCode, mediaSdkCode } from "$lib/components/media/mediaCode";
  import {
    buildRequest,
    type MediaDraft,
    MODE_IDS,
    MODES,
    modeMeta,
    newDraft,
    requestProblems,
  } from "$lib/components/media/mediaMeta";
  import { session } from "$lib/state/session.svelte";

  /**
   * Media: image, video, music, avatar and PPT generation as jobs — the same `output.mode` the SDK's
   * `generate()` takes, polled until the handler is done, then shown or downloaded. The prompt and the
   * per-mode options persist per browser (binaries excluded) so a half-set form survives a reload.
   */
  const STORAGE_KEY = "nl.media.draft";
  const POLL_MS = 1500;
  type Saved = {
    mode: DashboardMediaMode;
    prompt: Record<DashboardMediaMode, string>;
    draft: MediaDraft;
  };

  let mode = $state<DashboardMediaMode>("image");
  let prompts = $state<Record<DashboardMediaMode, string>>({
    image: "",
    video: "",
    music: "",
    avatar: "",
    ppt: "",
  });
  let draft = $state<MediaDraft>(newDraft());

  let providers = $state<DashboardMediaProviderInfo[]>([]);
  let providersError = $state<string | null>(null);
  /** The server has no route for this feature yet. */
  let unavailable = $state(false);

  let jobs = $state<DashboardMediaJob[]>([]);
  let jobsLoading = $state(true);
  let jobsError = $state<string | null>(null);

  let submitting = $state(false);
  let submitError = $state<string | null>(null);
  let focusedJob = $state<string | null>(null);

  const timers = new SvelteMap<string, ReturnType<typeof setTimeout>>();
  let unmounted = false;

  const meta = $derived(modeMeta(mode));
  const prompt = $derived(prompts[mode]);
  const problems = $derived(requestProblems(mode, prompt, draft));
  const canGenerate = $derived(!submitting && problems.length === 0);
  const request = $derived(buildRequest(mode, prompt || meta.placeholder, draft));
  const sdk = $derived(mediaSdkCode(request));
  const cli = $derived(mediaCliCode(request));

  const active = $derived(jobs.filter((j) => j.status === "queued" || j.status === "running"));
  const recent = $derived(
    jobs.filter((j) => j.status === "failed" || (j.status === "done" && j.id === focusedJob)),
  );
  const shown = $derived([...active, ...recent]);

  function restore(): void {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return;
      const saved = JSON.parse(raw) as Partial<Saved>;
      if (saved.mode && MODE_IDS.includes(saved.mode)) mode = saved.mode;
      if (saved.prompt) prompts = { ...prompts, ...saved.prompt };
      if (saved.draft) {
        const base = newDraft();
        draft = {
          image: { ...base.image, ...saved.draft.image },
          video: { ...base.video, ...saved.draft.video, image: undefined },
          music: { ...base.music, ...saved.draft.music },
          avatar: { ...base.avatar, ...saved.draft.avatar, image: undefined, audio: undefined },
          ppt: { ...base.ppt, ...saved.draft.ppt },
        };
      }
    } catch {
      /* a stale draft starts fresh */
    }
  }

  function persist(): void {
    try {
      const saved: Saved = {
        mode,
        prompt: prompts,
        draft: {
          ...draft,
          video: { ...draft.video, image: undefined },
          avatar: { ...draft.avatar, image: undefined, audio: undefined },
        },
      };
      localStorage.setItem(STORAGE_KEY, JSON.stringify(saved));
    } catch {
      /* private mode */
    }
  }

  function upsert(job: DashboardMediaJob): void {
    const i = jobs.findIndex((j) => j.id === job.id);
    jobs = i === -1 ? [job, ...jobs] : jobs.map((j) => (j.id === job.id ? job : j));
  }

  function schedule(id: string, delay = POLL_MS): void {
    clearTimeout(timers.get(id));
    timers.set(
      id,
      setTimeout(() => void poll(id), delay),
    );
  }

  async function poll(id: string): Promise<void> {
    if (unmounted) return;
    try {
      const job = await mediaApi.job(id);
      upsert(job);
      if (job.status === "queued" || job.status === "running") schedule(id);
      else {
        timers.delete(id);
        void session.refresh();
      }
    } catch (e) {
      const current = jobs.find((j) => j.id === id);
      if (current && (current.status === "queued" || current.status === "running")) {
        upsert({
          ...current,
          status: "failed",
          error: `Lost the job while polling: ${describeError(e)}`,
        });
      }
      timers.delete(id);
    }
  }

  /** Jobs come a page at a time; "Load more" under the gallery appends older ones. */
  let jobsCursor = $state<string | undefined>(undefined);
  let jobsLoadingMore = $state(false);
  let jobsMoreError = $state<string | null>(null);

  async function loadMoreJobs(): Promise<void> {
    if (!jobsCursor || jobsLoadingMore) return;
    jobsLoadingMore = true;
    jobsMoreError = null;
    try {
      const page = await mediaApi.jobs({ cursor: jobsCursor });
      const known = new Set(jobs.map((j) => j.id));
      jobs = [...jobs, ...page.items.filter((j) => !known.has(j.id))];
      jobsCursor = page.nextCursor;
    } catch (e) {
      jobsMoreError = describeError(e);
    } finally {
      jobsLoadingMore = false;
    }
  }

  async function loadJobs(): Promise<void> {
    jobsLoading = true;
    jobsError = null;
    try {
      const page = await mediaApi.jobs();
      jobs = page.items;
      jobsCursor = page.nextCursor;
      for (const job of jobs) {
        if (job.status === "queued" || job.status === "running") schedule(job.id, 300);
      }
    } catch (e) {
      if (isRouteMissing(e)) unavailable = true;
      jobsError = describeError(e);
    } finally {
      jobsLoading = false;
    }
  }

  async function loadProviders(): Promise<void> {
    providersError = null;
    try {
      providers = await mediaApi.providers();
    } catch (e) {
      if (isRouteMissing(e)) unavailable = true;
      providersError = describeError(e);
    }
  }

  onMount(() => {
    restore();
    void loadProviders();
    void loadJobs();
    return () => {
      unmounted = true;
      for (const t of timers.values()) clearTimeout(t);
    };
  });

  async function generate(): Promise<void> {
    if (!canGenerate) return;
    submitting = true;
    submitError = null;
    try {
      const job = await mediaApi.create(buildRequest(mode, prompt, draft));
      upsert(job);
      focusedJob = job.id;
      schedule(job.id, 600);
    } catch (e) {
      submitError = describeError(e);
    } finally {
      submitting = false;
    }
  }

  async function remove(id: string): Promise<void> {
    clearTimeout(timers.get(id));
    timers.delete(id);
    jobs = jobs.filter((j) => j.id !== id);
    if (focusedJob === id) focusedJob = null;
    try {
      await mediaApi.remove(id);
    } catch {
      /* already gone from the list; the next load tells the truth */
    }
  }

  function setMode(index: number): void {
    mode = MODE_IDS[index] ?? "image";
    submitError = null;
    persist();
  }
</script>

<svelte:head>
  <title>Media · NeuroLink Dashboard</title>
</svelte:head>

<div class="nl-page">
  <PageHeader
    title="Media"
    lead="Image, video, music, avatar and presentation generation — the output modes of generate(), run as jobs you can watch, with the handler and model named on every result."
  />
  {#if unavailable}
    <NotOnServer feature="Media" />
  {:else}
    <div class="media">
      <div class="media__form">
        <Panel title="Generate" hint={meta.lead}>
          <div class="tabs">
            <Tabs
              items={MODES.map((m) => m.label)}
              activeIndex={MODE_IDS.indexOf(mode)}
              onchange={setMode}
              ariaLabel="Generation mode"
            />
          </div>

          <div class="form">
            {#if providersError}
              <Notice tone="warn" title="Could not load the media roster.">
                {providersError} — the provider pickers show nothing until it loads.
                {#snippet action()}
                  <Button
                    text="Retry"
                    variant="ghost"
                    size="sm"
                    onclick={() => void loadProviders()}
                  />
                {/snippet}
              </Notice>
            {/if}

            <div class="prompt">
              <Input
                label={meta.promptLabel}
                value={prompt}
                placeholder={meta.placeholder}
                useTextArea={true}
                rows={3}
                autoResize={true}
                maxRows={10}
                maxLength={4000}
                showCount={true}
                oninput={(v: string) => {
                  prompts = { ...prompts, [mode]: v };
                  persist();
                }}
                disable={submitting}
              />
            </div>

            {#key mode}
              <ModeControls
                {mode}
                {draft}
                {providers}
                disabled={submitting}
                onchange={(next) => {
                  draft = next;
                  persist();
                }}
              />
            {/key}

            {#if submitError}
              <Notice tone="err" title="The job was refused.">{submitError}</Notice>
            {/if}

            <div class="run">
              <Button
                text={submitting ? "Starting…" : `Generate ${meta.label.toLowerCase()}`}
                variant="primary"
                loading={submitting}
                disabled={!canGenerate}
                onclick={() => void generate()}
              />
              {#if problems[0] && !submitting}
                <span class="run__problem">{problems[0]}</span>
              {/if}
              <ShowAsCode {sdk} {cli} />
            </div>
          </div>
        </Panel>
      </div>

      <aside class="media__aside" aria-label="Jobs">
        <Panel
          title="Jobs"
          hint={active.length
            ? `${active.length} in flight`
            : jobs.length
              ? `${jobs.filter((j) => j.status === "done").length} done · ${jobs.filter((j) => j.status === "failed").length} failed`
              : undefined}
        >
          {#if jobsLoading}
            <div class="skeleton" aria-busy="true">
              <Shimmer />
              <Shimmer />
            </div>
          {:else if jobsError}
            <Notice tone="err" title="Could not load jobs.">
              {jobsError}
              {#snippet action()}
                <Button text="Retry" variant="ghost" size="sm" onclick={() => void loadJobs()} />
              {/snippet}
            </Notice>
          {:else if shown.length === 0}
            <EmptyPanel
              icon="media"
              title="No job running"
              body="Press Generate. Each job shows its handler, progress and result here; finished ones move to the gallery below."
            />
          {:else}
            <div class="jobs" aria-live="polite">
              {#each shown as job (job.id)}
                <JobCard {job} onremove={(id) => void remove(id)} />
              {/each}
            </div>
          {/if}
        </Panel>
      </aside>
    </div>

    <Panel
      title="Gallery"
      hint={jobs.some((j) => j.status === "done")
        ? "everything finished in this sign-in"
        : undefined}
    >
      <Gallery {jobs} onopen={(id) => (focusedJob = id)} />
      <LoadMore
        shown={jobs.length}
        hasMore={jobsCursor !== undefined}
        loading={jobsLoadingMore}
        error={jobsMoreError}
        noun="jobs"
        onmore={() => void loadMoreJobs()}
      />
    </Panel>
  {/if}
</div>

<style>
  .media {
    display: grid;
    grid-template-columns: minmax(0, 3fr) minmax(360px, 2fr);
    gap: var(--nl-space-5);
    align-items: start;
  }
  .media__form,
  .media__aside {
    display: grid;
    gap: var(--nl-space-5);
    min-width: 0;
  }
  .tabs {
    margin-bottom: var(--nl-space-4);
  }
  .form {
    display: grid;
    gap: var(--nl-space-4);
    min-width: 0;
  }
  .prompt {
    --input-width: 100%;
    --input-container-width: 100%;
    --input-margin: 0;
    --input-container-margin: 0;
  }
  .run {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--nl-space-3);
    padding-top: var(--nl-space-2);
  }
  .run__problem {
    flex: 1 1 12ch;
    color: var(--nl-ink-3);
    font-size: var(--nl-text-xs);
  }
  .jobs {
    display: grid;
    gap: var(--nl-space-3);
  }
  .skeleton {
    display: grid;
    gap: var(--nl-space-3);
    --shimmer-width: 100%;
    --shimmer-height: 48px;
    --shimmer-border-radius: var(--nl-radius-md);
  }
  @media (max-width: 1100px) {
    .media {
      grid-template-columns: minmax(0, 1fr);
    }
  }
</style>
