<script lang="ts">
  import "@juspay/svelte-ui-components/theme-dark.css";
  import "../styles/tokens.css";
  import "../styles/base.css";

  import { onMount, untrack, type Snippet } from "svelte";
  import { Button } from "@juspay/svelte-ui-components";
  import { page } from "$app/state";
  import { goto } from "$app/navigation";
  import AppShell from "$lib/components/shell/AppShell.svelte";
  import { catalog } from "$lib/state/catalog.svelte";
  import { preferences } from "$lib/state/preferences.svelte";
  import { session } from "$lib/state/session.svelte";

  type Props = { children: Snippet };
  let { children }: Props = $props();

  const onLogin = $derived(page.url.pathname === "/login");
  /** Full-screen pages for a signed-in person, without the sidebar: an app's consent card. */
  const bare = $derived(page.url.pathname === "/authorize");

  // One-shot initialisation. Not an $effect: session.load() reads session.status, and an effect that
  // called it would re-run on every status change and loop between "loading" and "signed-in".
  onMount(() => {
    preferences.apply();
    const stop = preferences.watchSystemTheme();
    void session.load();
    return stop;
  });

  // The sign-in gate: unauthenticated people see /login and nothing else; signed-in people never see /login.
  // Dependencies are read first; the side effects run untracked so they cannot subscribe to what they touch.
  $effect(() => {
    const status = session.status;
    const login = onLogin;
    const url = page.url;
    untrack(() => {
      if (status === "signed-out" && !login) {
        const returnTo = url.pathname + url.search;
        void goto(`/login${returnTo !== "/" ? `?return_to=${encodeURIComponent(returnTo)}` : ""}`, {
          replaceState: true,
        });
      } else if (status === "signed-in") {
        void catalog.load();
        if (login)
          void goto(new URLSearchParams(url.search).get("return_to") ?? "/", {
            replaceState: true,
          });
      }
    });
  });
</script>

<svelte:head>
  <title>NeuroLink Dashboard</title>
</svelte:head>

{#if onLogin}
  {@render children()}
{:else if session.status === "signed-in" && bare}
  {@render children()}
{:else if session.status === "signed-in"}
  <AppShell>{@render children()}</AppShell>
{:else if session.status === "signed-out" && session.error}
  <div class="gate">
    <img src="/neurolink-mark.svg" alt="" width="40" height="40" />
    <h1>Can't reach the NeuroLink server</h1>
    <p>{session.error}</p>
    <Button text="Try again" variant="secondary" onclick={() => session.load()} />
  </div>
{:else}
  <div class="gate" aria-busy="true">
    <img src="/neurolink-mark.svg" alt="" width="40" height="40" class="gate__mark" />
    <span class="sr-only">Loading</span>
  </div>
{/if}

<style>
  .gate {
    display: grid;
    place-content: center;
    justify-items: center;
    gap: var(--nl-space-3);
    min-height: 100dvh;
    padding: var(--nl-gutter);
    text-align: center;
    color: var(--nl-ink-2);
  }
  .gate h1 {
    color: var(--nl-ink);
    font-size: var(--nl-text-xl);
  }
  .gate__mark {
    animation: breathe var(--nl-dur-ambient) var(--nl-ease-in-out) infinite alternate;
  }
  @keyframes breathe {
    from {
      opacity: 0.45;
    }
    to {
      opacity: 1;
    }
  }
</style>
