<script lang="ts">
  import { page } from "$app/state";
  import AppIcon from "$lib/components/common/AppIcon.svelte";
  import { HOME, navGroupsFor, navItemFor } from "$lib/nav";
  import { session } from "$lib/state/session.svelte";
  import { initials } from "$lib/utils/format";

  type Props = { onnavigate?: () => void };
  let { onnavigate }: Props = $props();

  const current = $derived(navItemFor(page.url.pathname));
  const user = $derived(session.user);
  const groups = $derived(navGroupsFor(user?.operator === true));
</script>

<nav class="rail" aria-label="Primary">
  <a class="brand" href="/" onclick={onnavigate}>
    <img src="/neurolink-mark.svg" alt="" width="28" height="28" />
    <span class="brand__name">NeuroLink</span>
    {#if session.info?.server.version}
      <span class="brand__version">v{session.info.server.version}</span>
    {/if}
  </a>

  <a
    class="item"
    class:item--active={current.id === HOME.id}
    href={HOME.href}
    aria-current={current.id === HOME.id ? "page" : undefined}
    onclick={onnavigate}
  >
    <AppIcon name={HOME.icon} />
    <span>{HOME.label}</span>
  </a>

  {#each groups as group (group.label)}
    <div class="group">{group.label}</div>
    {#each group.items as item (item.id)}
      <a
        class="item"
        class:item--active={current.id === item.id}
        href={item.href}
        aria-current={current.id === item.id ? "page" : undefined}
        onclick={onnavigate}
      >
        <AppIcon name={item.icon} />
        <span>{item.label}</span>
      </a>
    {/each}
  {/each}

  {#if user}
    <a class="user" href="/settings" onclick={onnavigate}>
      {#if user.picture}
        <img
          class="user__avatar"
          src={user.picture}
          alt=""
          width="28"
          height="28"
          referrerpolicy="no-referrer"
        />
      {:else}
        <span class="user__avatar user__avatar--initials">{initials(user.name, user.email)}</span>
      {/if}
      <span class="user__text">
        <span class="user__name">{user.name}</span>
        <span class="user__email">{user.email}</span>
      </span>
    </a>
  {/if}
</nav>

<style>
  .rail {
    display: flex;
    flex-direction: column;
    height: 100%;
    padding: var(--nl-space-4) var(--nl-space-3);
    color: var(--nl-rail-ink);
    overflow-y: auto;
  }
  .brand {
    display: flex;
    align-items: center;
    gap: var(--nl-space-2);
    padding: var(--nl-space-1) var(--nl-space-2) var(--nl-space-4);
    color: inherit;
    text-decoration: none;
  }
  .brand img {
    border-radius: 50%;
  }
  .brand__name {
    font-weight: var(--nl-weight-semibold);
    font-size: var(--nl-text-md);
    letter-spacing: var(--nl-tracking-tight);
  }
  .brand__version {
    margin-left: auto;
    padding: 2px 5px;
    border: 1px solid var(--nl-rail-line);
    border-radius: var(--nl-radius-xs);
    color: var(--nl-rail-ink-2);
    font-family: var(--nl-font-mono);
    font-size: var(--nl-text-2xs);
  }
  .group {
    padding: var(--nl-space-4) var(--nl-space-2) var(--nl-space-1);
    color: var(--nl-rail-ink-2);
    font-size: var(--nl-text-xs);
    font-weight: var(--nl-weight-medium);
  }
  .item {
    display: flex;
    align-items: center;
    gap: var(--nl-space-2);
    min-height: var(--nl-control-h);
    padding: 0 var(--nl-space-2);
    margin-bottom: 1px;
    border-radius: var(--nl-radius-md);
    color: var(--nl-rail-ink);
    font-size: var(--nl-text-base);
    text-decoration: none;
    transition: background-color var(--nl-dur-fast) var(--nl-ease-out);
  }
  .item :global(.app-icon) {
    color: var(--nl-rail-ink-2);
  }
  .item:hover {
    background: var(--nl-rail-hover-bg);
    text-decoration: none;
  }
  .item--active,
  .item--active:hover {
    background: var(--nl-rail-active-bg);
    color: var(--nl-rail-active-ink);
    font-weight: var(--nl-weight-medium);
  }
  .item--active :global(.app-icon) {
    color: currentColor;
  }
  .user {
    display: flex;
    align-items: center;
    gap: var(--nl-space-2);
    margin-top: auto;
    padding: var(--nl-space-3) var(--nl-space-2) var(--nl-space-1);
    border-top: 1px solid var(--nl-rail-line);
    color: inherit;
    text-decoration: none;
    min-width: 0;
  }
  .user:hover {
    text-decoration: none;
  }
  .user__avatar {
    width: 28px;
    height: 28px;
    border-radius: 50%;
    flex: none;
  }
  .user__avatar--initials {
    display: grid;
    place-items: center;
    background: var(--nl-accent);
    color: var(--nl-accent-ink);
    font-size: var(--nl-text-2xs);
    font-weight: var(--nl-weight-semibold);
  }
  .user__text {
    display: grid;
    min-width: 0;
    line-height: var(--nl-leading-snug);
  }
  .user__name {
    font-size: var(--nl-text-sm);
    font-weight: var(--nl-weight-medium);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .user__email {
    color: var(--nl-rail-ink-2);
    font-size: var(--nl-text-xs);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
</style>
