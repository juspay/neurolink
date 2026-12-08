<script lang="ts">
  import { Button } from "@juspay/svelte-ui-components";
  import { page } from "$app/state";
  import Notice from "$lib/components/common/Notice.svelte";
  import { auth } from "$lib/api";

  const params = $derived(new URLSearchParams(page.url.search));
  const error = $derived(params.get("error"));
  const returnTo = $derived(params.get("return_to") ?? "/");

  const message = $derived.by(() => {
    switch (error) {
      case "not_allowlisted":
        return "That Google account isn't on the allowlist for this NeuroLink server. Sign in with your work account, or ask the operator to add you.";
      case "oidc":
        return "Google sign-in didn't complete. Try again; if it keeps failing, the server's Google credentials may be misconfigured.";
      default:
        return null;
    }
  });
</script>

<svelte:head>
  <title>Sign in · NeuroLink Dashboard</title>
</svelte:head>

<div class="login">
  <div class="login__card">
    <img src="/neurolink-mark.svg" alt="" width="48" height="48" />
    <h1>NeuroLink Dashboard</h1>
    <p class="login__lead">
      Every NeuroLink capability — chat, agents, decisions, voice, knowledge, media — through one
      UI, on the same server your SDK and CLI use.
    </p>

    {#if message}
      <Notice tone="err">{message}</Notice>
    {/if}

    <Button text="Continue with Google" href={auth.googleStartUrl(returnTo)} fullWidth={true} />

    <p class="login__fine">
      Sign-in is limited to allowlisted Google Workspace accounts. Nothing is stored beyond your
      name, email and the keys you add yourself.
    </p>
  </div>
</div>

<style>
  .login {
    display: grid;
    place-items: center;
    min-height: 100dvh;
    padding: var(--nl-gutter);
    background:
      radial-gradient(60% 50% at 50% 0%, var(--nl-accent-soft) 0%, transparent 70%), var(--nl-bg);
  }
  .login__card {
    display: grid;
    justify-items: center;
    text-align: center;
    gap: var(--nl-space-4);
    width: min(420px, 100%);
    padding: var(--nl-space-8) var(--nl-space-6);
    background: var(--nl-surface);
    border: 1px solid var(--nl-line);
    border-radius: var(--nl-radius-xl);
    box-shadow: var(--nl-shadow-2);
  }
  .login__card img {
    border-radius: 50%;
  }
  .login__card h1 {
    font-size: var(--nl-text-xl);
  }
  .login__lead {
    color: var(--nl-ink-2);
    font-size: var(--nl-text-base);
    max-width: 36ch;
  }
  .login__fine {
    color: var(--nl-ink-3);
    font-size: var(--nl-text-xs);
    max-width: 40ch;
  }
</style>
