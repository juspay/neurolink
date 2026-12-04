<script lang="ts">
  import { Button } from "@juspay/svelte-ui-components";
  import { page } from "$app/state";
  import { onMount } from "svelte";
  import type { DashboardAppConsentDetails } from "@nl-types";
  import AppBrandIcon from "$lib/components/common/AppBrandIcon.svelte";
  import AppIcon from "$lib/components/common/AppIcon.svelte";
  import Notice from "$lib/components/common/Notice.svelte";
  import { appConsent, auth, describeError } from "$lib/api";
  import { initials } from "$lib/utils/format";

  /** The authorize request's own fields, passed back unchanged with the decision. */
  const REQUEST_FIELDS = [
    "response_type",
    "client_id",
    "redirect_uri",
    "code_challenge",
    "code_challenge_method",
    "state",
    "device_name",
  ] as const;

  const search = $derived(new URLSearchParams(page.url.search));
  const refused = $derived(search.get("refused"));
  const refusedMessage = $derived(search.get("message"));
  const fields = $derived(
    REQUEST_FIELDS.flatMap((name) => {
      const value = search.get(name);
      return value === null ? [] : [[name, value] as const];
    }),
  );

  /** Registered apps with a brand icon the dashboard ships; others show their initial. */
  const BRANDED = new Set(["vaani"]);

  let details = $state<DashboardAppConsentDetails | null>(null);
  let loadError = $state<string | null>(null);
  let decision = $state<"allow" | "deny" | null>(null);
  let switching = $state(false);
  let form: HTMLFormElement | undefined = $state();

  onMount(() => {
    if (refused) return;
    const query = new URLSearchParams(fields.map(([k, v]) => [k, v])).toString();
    appConsent
      .details(query)
      .then((d) => (details = d))
      .catch((e: unknown) => (loadError = describeError(e)));
  });

  function decide(choice: "allow" | "deny"): void {
    decision = choice;
    // A real form POST: the server answers with a redirect to the app's loopback address.
    queueMicrotask(() => form?.submit());
  }

  async function switchAccount(): Promise<void> {
    switching = true;
    try {
      await auth.logout();
    } finally {
      location.href = auth.googleStartUrl(page.url.pathname + page.url.search);
    }
  }

  const appName = $derived(details?.client.name ?? "the app");
</script>

<svelte:head>
  <title>Sign in to {appName} · NeuroLink</title>
</svelte:head>

<div class="consent">
  <div class="card">
    <div class="marks" aria-hidden="true">
      <img src="/neurolink-mark.svg" alt="" width="44" height="44" class="marks__nl" />
      <span class="marks__link"><AppIcon name="arrowRight" size={16} /></span>
      {#if details && BRANDED.has(details.client.id)}
        <AppBrandIcon app="vaani" size={60} />
      {:else}
        <span class="marks__app">{(details?.client.name ?? "?").slice(0, 1).toUpperCase()}</span>
      {/if}
    </div>

    {#if refused}
      <h1>This sign-in can't continue</h1>
      <Notice tone="err">{refusedMessage ?? "The request from the app was not valid."}</Notice>
      <p class="fine">Close this tab and start the sign-in again from the app.</p>
      <Button text="Open the dashboard" variant="secondary" href="/" fullWidth={true} />
    {:else if loadError}
      <h1>Couldn't load this request</h1>
      <Notice tone="err">{loadError}</Notice>
      <p class="fine">Close this tab and start the sign-in again from the app.</p>
    {:else if !details}
      <h1 class="loading">Checking the request…</h1>
    {:else if decision === "allow"}
      <h1>Returning to {appName}…</h1>
      <p class="lead">You're signed in. You can close this tab once {appName} confirms.</p>
    {:else if decision === "deny"}
      <h1>Sign-in cancelled</h1>
      <p class="lead">{appName} was not given access. You can close this tab.</p>
    {:else}
      <h1>Sign in to {appName}</h1>
      <p class="lead">with your NeuroLink account</p>
      {#if details.deviceName}
        <p class="device"><AppIcon name="monitor" size={14} /><span>{details.deviceName}</span></p>
      {/if}

      <div class="account">
        <span class="account__avatar">{initials(details.user.name, details.user.email)}</span>
        <span class="account__who">
          <strong>{details.user.name}</strong>
          <span>{details.user.email}</span>
        </span>
        <button class="account__switch" type="button" onclick={switchAccount} disabled={switching}>
          {switching ? "Switching…" : "Not you?"}
        </button>
      </div>

      <ul class="grants" aria-label="{appName} will be able to">
        <li>
          <AppIcon name="voice" size={16} />
          <span>Transcribe your voice and keep your dictations in your account</span>
        </li>
        <li>
          <AppIcon name="spark" size={16} />
          <span>Use NeuroLink's models and features as you, with your access</span>
        </li>
        <li>
          <AppIcon name="shield" size={16} />
          <span>Send usage and error logs, never the text you dictate</span>
        </li>
      </ul>

      <div class="actions">
        <Button text="Cancel" variant="secondary" onclick={() => decide("deny")} fullWidth={true} />
        <Button text="Allow" onclick={() => decide("allow")} fullWidth={true} />
      </div>

      <p class="fine">
        You can sign {appName} out any time from <a href="/settings">Settings</a>, under Signed-in
        apps.
      </p>
    {/if}

    <form bind:this={form} method="post" action={appConsent.decisionUrl} hidden>
      {#each fields as [name, value] (name)}
        <input type="hidden" {name} {value} />
      {/each}
      <input type="hidden" name="consent_token" value={details?.consentToken ?? ""} />
      <input type="hidden" name="decision" value={decision ?? ""} />
    </form>
  </div>
</div>

<style>
  .consent {
    display: grid;
    place-items: center;
    min-height: 100dvh;
    padding: var(--nl-gutter);
    background:
      radial-gradient(60% 50% at 50% 0%, var(--nl-accent-soft) 0%, transparent 70%), var(--nl-bg);
  }
  .card {
    display: grid;
    justify-items: center;
    text-align: center;
    gap: var(--nl-space-4);
    width: min(440px, 100%);
    padding: var(--nl-space-8) var(--nl-space-6);
    background: var(--nl-surface);
    border: 1px solid var(--nl-line);
    border-radius: var(--nl-radius-xl);
    box-shadow: var(--nl-shadow-2);
  }
  .marks {
    display: flex;
    align-items: center;
    gap: var(--nl-space-3);
    color: var(--nl-ink-3);
  }
  .marks__nl {
    border-radius: 50%;
  }
  .marks__app {
    display: grid;
    place-items: center;
    width: 44px;
    height: 44px;
    border-radius: var(--nl-radius-lg);
    background: var(--nl-accent);
    color: var(--nl-accent-ink);
    font-size: var(--nl-text-lg);
    font-weight: var(--nl-weight-semibold);
  }
  h1 {
    font-size: var(--nl-text-xl);
  }
  .loading {
    color: var(--nl-ink-2);
  }
  .lead {
    margin-top: calc(-1 * var(--nl-space-2));
    color: var(--nl-ink-2);
  }
  .device {
    display: inline-flex;
    align-items: center;
    gap: var(--nl-space-2);
    margin-top: calc(-1 * var(--nl-space-2));
    padding: var(--nl-space-1) var(--nl-space-3);
    border-radius: var(--nl-radius-pill);
    background: var(--nl-surface-2);
    color: var(--nl-ink-2);
    font-size: var(--nl-text-sm);
  }
  .account {
    display: flex;
    align-items: center;
    gap: var(--nl-space-3);
    width: 100%;
    padding: var(--nl-space-3);
    border: 1px solid var(--nl-line);
    border-radius: var(--nl-radius-lg);
    background: var(--nl-surface-2);
    text-align: left;
  }
  .account__avatar {
    display: grid;
    place-items: center;
    flex: none;
    width: 36px;
    height: 36px;
    border-radius: 50%;
    background: var(--nl-accent);
    color: var(--nl-accent-ink);
    font-size: var(--nl-text-sm);
    font-weight: var(--nl-weight-semibold);
  }
  .account__who {
    display: grid;
    min-width: 0;
    flex: 1;
  }
  .account__who span {
    overflow: hidden;
    color: var(--nl-ink-2);
    font-size: var(--nl-text-sm);
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .account__switch {
    flex: none;
    padding: var(--nl-space-1) var(--nl-space-2);
    border: 0;
    border-radius: var(--nl-radius-sm);
    background: none;
    color: var(--nl-accent);
    font-size: var(--nl-text-sm);
    font-weight: var(--nl-weight-medium);
  }
  .account__switch:hover {
    background: var(--nl-accent-soft);
  }
  .grants {
    display: grid;
    gap: var(--nl-space-3);
    width: 100%;
    margin: 0;
    padding: 0;
    list-style: none;
    text-align: left;
  }
  .grants li {
    display: flex;
    align-items: flex-start;
    gap: var(--nl-space-3);
    color: var(--nl-ink);
    font-size: var(--nl-text-sm);
  }
  .grants li :global(.app-icon) {
    margin-top: 2px;
    color: var(--nl-accent);
  }
  .actions {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: var(--nl-space-3);
    width: 100%;
  }
  .fine {
    color: var(--nl-ink-3);
    font-size: var(--nl-text-xs);
    max-width: 40ch;
  }
  @media (max-width: 420px) {
    .actions {
      grid-template-columns: 1fr;
    }
  }
</style>
