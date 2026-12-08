<script lang="ts">
  import { page } from "$app/state";
  import { goto } from "$app/navigation";
  import { ThemeSwitcher, Toggle } from "@juspay/svelte-ui-components";
  import AppIcon from "$lib/components/common/AppIcon.svelte";
  import BudgetMeter from "./BudgetMeter.svelte";
  import { navItemFor } from "$lib/nav";
  import { preferences } from "$lib/state/preferences.svelte";
  import { session } from "$lib/state/session.svelte";
  import { initials } from "$lib/utils/format";

  type Props = { onmenu: () => void };
  let { onmenu }: Props = $props();

  const current = $derived(navItemFor(page.url.pathname));
  const user = $derived(session.user);

  async function signOut(): Promise<void> {
    await session.signOut();
    await goto("/login");
  }
</script>

<header class="topbar">
  <button class="menu-btn" type="button" onclick={onmenu} aria-label="Open navigation">
    <AppIcon name="menu" size={20} />
  </button>

  <span class="crumb">{current.label}</span>

  <span class="spacer"></span>

  <BudgetMeter />

  <label class="dev-toggle" title="Compact density, advanced controls shown">
    <Toggle
      checked={preferences.developerMode}
      text="Developer mode"
      onclick={(on: boolean) => preferences.setDeveloperMode(on)}
    />
  </label>

  <div class="theme">
    <ThemeSwitcher
      value={preferences.theme}
      storageKey="nl.theme"
      options={[{ value: "light" }, { value: "dark" }, { value: "system" }]}
      mode="toggle"
      onchange={(value: string) => preferences.setTheme(value as "light" | "dark" | "system")}
    />
  </div>

  {#if user}
    <button class="avatar" type="button" popovertarget="user-menu" aria-label="Account menu">
      {#if user.picture}
        <img src={user.picture} alt="" width="30" height="30" referrerpolicy="no-referrer" />
      {:else}
        {initials(user.name, user.email)}
      {/if}
    </button>
    <div id="user-menu" class="user-menu" popover="auto">
      <div class="user-menu__who">
        <strong>{user.name}</strong>
        <span>{user.email}</span>
        {#if user.operator}<span class="user-menu__role">Operator</span>{/if}
      </div>
      <a class="user-menu__item" href="/settings"><AppIcon name="settings" size={16} /> Settings</a>
      <button class="user-menu__item" type="button" onclick={signOut}
        ><AppIcon name="logout" size={16} /> Sign out</button
      >
    </div>
  {/if}
</header>

<style>
  .topbar {
    position: sticky;
    top: 0;
    z-index: var(--nl-z-topbar);
    display: flex;
    align-items: center;
    gap: var(--nl-space-3);
    height: var(--nl-topbar-h);
    padding: 0 var(--nl-gutter);
    background: color-mix(in srgb, var(--nl-bg) 86%, transparent);
    backdrop-filter: blur(10px);
    border-bottom: 1px solid var(--nl-line);
  }
  .menu-btn {
    display: none;
    place-items: center;
    width: 36px;
    height: 36px;
    margin-left: calc(var(--nl-space-2) * -1);
    border: 0;
    border-radius: var(--nl-radius-md);
    background: transparent;
    color: var(--nl-ink-2);
  }
  .menu-btn:hover {
    background: var(--nl-surface-2);
  }
  .crumb {
    font-weight: var(--nl-weight-semibold);
    font-size: var(--nl-text-md);
  }
  .spacer {
    flex: 1;
  }
  .dev-toggle {
    display: inline-flex;
    align-items: center;
    font-size: var(--nl-text-sm);
    color: var(--nl-ink-2);
    --toggle-font-size: var(--nl-text-sm);
  }
  .theme {
    display: inline-flex;
  }
  .avatar {
    display: grid;
    place-items: center;
    width: 30px;
    height: 30px;
    padding: 0;
    border: 0;
    border-radius: 50%;
    background: var(--nl-accent);
    color: var(--nl-accent-ink);
    font-size: var(--nl-text-2xs);
    font-weight: var(--nl-weight-semibold);
    overflow: hidden;
    anchor-name: --avatar;
  }
  .avatar img {
    width: 100%;
    height: 100%;
    object-fit: cover;
  }
  .user-menu {
    position: fixed;
    inset: auto var(--nl-gutter) auto auto;
    top: calc(var(--nl-topbar-h) + 4px);
    margin: 0;
    min-width: 240px;
    padding: var(--nl-space-2);
    border: 1px solid var(--nl-line);
    border-radius: var(--nl-radius-lg);
    background: var(--nl-surface);
    color: var(--nl-ink);
    box-shadow: var(--nl-shadow-3);
    z-index: var(--nl-z-dropdown);
  }
  .user-menu::backdrop {
    background: transparent;
  }
  .user-menu__who {
    display: grid;
    gap: 2px;
    padding: var(--nl-space-2) var(--nl-space-3) var(--nl-space-3);
    border-bottom: 1px solid var(--nl-line);
    margin-bottom: var(--nl-space-2);
    font-size: var(--nl-text-sm);
    color: var(--nl-ink-2);
  }
  .user-menu__who strong {
    color: var(--nl-ink);
    font-weight: var(--nl-weight-semibold);
  }
  .user-menu__role {
    justify-self: start;
    margin-top: var(--nl-space-1);
    padding: 1px 6px;
    border-radius: var(--nl-radius-pill);
    background: var(--nl-accent-soft);
    color: var(--nl-accent-soft-ink);
    font-size: var(--nl-text-xs);
    font-weight: var(--nl-weight-medium);
  }
  .user-menu__item {
    display: flex;
    align-items: center;
    gap: var(--nl-space-2);
    width: 100%;
    min-height: var(--nl-control-h-sm);
    padding: 0 var(--nl-space-3);
    border: 0;
    border-radius: var(--nl-radius-sm);
    background: transparent;
    color: var(--nl-ink);
    font-size: var(--nl-text-sm);
    text-align: left;
    text-decoration: none;
  }
  .user-menu__item:hover {
    background: var(--nl-surface-2);
    text-decoration: none;
  }
  @media (max-width: 900px) {
    .menu-btn {
      display: grid;
    }
    .dev-toggle {
      display: none;
    }
  }
</style>
