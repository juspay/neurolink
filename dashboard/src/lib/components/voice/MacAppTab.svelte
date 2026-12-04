<script lang="ts">
  import { Button } from "@juspay/svelte-ui-components";
  import { onMount } from "svelte";
  import type { DashboardAppRelease } from "@nl-types";
  import AppBrandIcon from "$lib/components/common/AppBrandIcon.svelte";
  import AppIcon from "$lib/components/common/AppIcon.svelte";
  import Notice from "$lib/components/common/Notice.svelte";
  import Panel from "$lib/components/common/Panel.svelte";
  import { describeError } from "$lib/api";
  import { downloads } from "$lib/api/downloads";

  let release = $state<DashboardAppRelease | null>(null);
  let error = $state<string | null>(null);
  let copied = $state(false);

  onMount(() => {
    downloads
      .vaani()
      .then((r) => (release = r))
      .catch((e: unknown) => (error = describeError(e)));
  });

  const sizeMb = $derived(release?.size ? (release.size / 1_048_576).toFixed(1) : null);
  const chips = $derived.by(() => {
    if (!release?.available) return [] as string[];
    const list: string[] = [];
    if (release.minimumSystemVersion) list.push(`macOS ${release.minimumSystemVersion}+`);
    const arch = release.architectures ?? [];
    if (arch.includes("arm64") && arch.includes("x86_64")) list.push("Apple silicon and Intel");
    else if (arch.includes("arm64")) list.push("Apple silicon");
    else if (arch.includes("x86_64")) list.push("Intel");
    if (sizeMb) list.push(`${sizeMb} MB`);
    return list;
  });

  async function copySha(): Promise<void> {
    if (!release?.sha256) return;
    try {
      await navigator.clipboard.writeText(release.sha256);
      copied = true;
      setTimeout(() => (copied = false), 1500);
    } catch {
      copied = false;
    }
  }
</script>

<div class="mac">
  <section class="hero" aria-label="Vaani for Mac">
    <AppBrandIcon app="vaani" size={96} />
    <div class="hero__text">
      <h2>Vaani for Mac</h2>
      <p>
        Hold a key in any app, speak in any mix of languages, and clean text lands where your cursor
        is. Same engines and dictionary as this page, signed in with your NeuroLink account.
      </p>
      {#if chips.length}
        <ul class="chips" aria-label="Requirements">
          {#each chips as chip (chip)}<li>{chip}</li>{/each}
        </ul>
      {/if}
    </div>
    <div class="hero__action">
      {#if release?.available && release.downloadUrl}
        <Button
          text={`Download${release.version ? ` v${release.version}` : ""}`}
          href={release.downloadUrl}
        />
        {#if release.build}<span class="build">Build {release.build}</span>{/if}
      {:else if !release && !error}
        <span class="build">Checking for a build…</span>
      {/if}
    </div>
  </section>

  {#if error}
    <Notice tone="err">{error}</Notice>
  {:else if release && !release.available}
    <Notice tone="info" title="Coming soon"
      >{release.reason ?? "No Mac build is available yet."}</Notice
    >
  {/if}

  {#if release?.available}
    <div class="grid">
      <Panel title="Install" hint="about a minute">
        <ol class="steps">
          <li>
            <strong>Open the downloaded file</strong>
            <span>and drag Vaani into Applications.</span>
          </li>
          {#if !release.notarized}
            <li>
              <strong>First launch only:</strong>
              <span>
                macOS can't check this build with Apple yet. Open Vaani once, then go to System
                Settings → Privacy &amp; Security and choose <em>Open Anyway</em>. The note inside
                the disk image shows the same steps.
              </span>
            </li>
          {/if}
          <li>
            <strong>Sign in with Google</strong>
            <span>— Vaani opens your browser; approve it with your NeuroLink account.</span>
          </li>
          <li>
            <strong>Allow Microphone and Accessibility</strong>
            <span>so Vaani can hear you and type into the app you're in.</span>
          </li>
          <li>
            <strong>Hold the shortcut and speak.</strong>
            <span>Your dictionary and history follow your account.</span>
          </li>
        </ol>
      </Panel>

      <Panel title="About this build">
        <dl class="facts">
          {#if release.version}<dt>Version</dt>
            <dd>{release.version}</dd>{/if}
          {#if release.build}<dt>Build</dt>
            <dd>{release.build}</dd>{/if}
          {#if release.builtAt}<dt>Built</dt>
            <dd>{new Date(release.builtAt).toLocaleString()}</dd>{/if}
          <dt>Signed</dt>
          <dd>{release.notarized ? "Notarized by Apple" : "Developer-signed, not notarized"}</dd>
          {#if release.sha256}
            <dt>SHA-256</dt>
            <dd class="sha">
              <code>{release.sha256}</code>
              <button type="button" class="copy" onclick={copySha} aria-label="Copy SHA-256">
                <AppIcon name={copied ? "check" : "copy"} size={14} />
              </button>
            </dd>
          {/if}
        </dl>
        <p class="fine">
          Verify with <code
            >shasum -a 256 ~/Downloads/{release.downloadUrl ? "Vaani-*.dmg" : ""}</code
          >. Sign Vaani out any time from Settings → Signed-in apps.
        </p>
      </Panel>
    </div>
  {/if}
</div>

<style>
  .mac {
    display: grid;
    gap: var(--nl-space-5);
  }
  .hero {
    display: grid;
    grid-template-columns: auto minmax(0, 1fr) auto;
    align-items: center;
    gap: var(--nl-space-5);
    padding: var(--nl-space-6);
    border: 1px solid var(--nl-line);
    border-radius: var(--nl-radius-xl);
    background:
      radial-gradient(80% 120% at 0% 0%, var(--nl-accent-soft) 0%, transparent 60%),
      var(--nl-surface);
  }
  .hero__text {
    display: grid;
    gap: var(--nl-space-2);
  }
  .hero__text h2 {
    font-size: var(--nl-text-xl);
  }
  .hero__text p {
    max-width: 60ch;
    color: var(--nl-ink-2);
  }
  .chips {
    display: flex;
    flex-wrap: wrap;
    gap: var(--nl-space-2);
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .chips li {
    padding: var(--nl-space-1) var(--nl-space-3);
    border-radius: var(--nl-radius-pill);
    background: var(--nl-surface-2);
    color: var(--nl-ink-2);
    font-size: var(--nl-text-sm);
  }
  .hero__action {
    display: grid;
    justify-items: center;
    gap: var(--nl-space-2);
  }
  .build {
    color: var(--nl-ink-3);
    font-size: var(--nl-text-xs);
  }
  .grid {
    display: grid;
    grid-template-columns: minmax(0, 1.3fr) minmax(0, 1fr);
    gap: var(--nl-space-5);
    align-items: start;
  }
  .steps {
    display: grid;
    gap: var(--nl-space-3);
    margin: 0;
    padding-left: var(--nl-space-5);
  }
  .steps li {
    color: var(--nl-ink);
  }
  .steps span {
    color: var(--nl-ink-2);
  }
  .facts {
    display: grid;
    grid-template-columns: auto minmax(0, 1fr);
    gap: var(--nl-space-2) var(--nl-space-4);
    margin: 0;
    font-size: var(--nl-text-sm);
  }
  .facts dt {
    color: var(--nl-ink-3);
  }
  .facts dd {
    margin: 0;
    color: var(--nl-ink);
  }
  .sha {
    display: flex;
    align-items: flex-start;
    gap: var(--nl-space-2);
    min-width: 0;
  }
  .sha code {
    overflow-wrap: anywhere;
    font-size: var(--nl-text-xs);
  }
  .copy {
    flex: none;
    padding: var(--nl-space-1);
    border: 0;
    border-radius: var(--nl-radius-sm);
    background: none;
    color: var(--nl-ink-2);
  }
  .copy:hover {
    background: var(--nl-surface-2);
  }
  .fine {
    margin-top: var(--nl-space-4);
    color: var(--nl-ink-3);
    font-size: var(--nl-text-xs);
  }
  @media (max-width: 900px) {
    .hero {
      grid-template-columns: auto minmax(0, 1fr);
    }
    .hero__action {
      grid-column: 1 / -1;
      justify-items: stretch;
    }
    .grid {
      grid-template-columns: minmax(0, 1fr);
    }
  }
</style>
