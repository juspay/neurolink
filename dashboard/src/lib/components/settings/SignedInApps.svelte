<script lang="ts">
  import type { DashboardAppGrant } from "@nl-types";
  import { onMount } from "svelte";
  import { Button, Modal, Shimmer } from "@juspay/svelte-ui-components";
  import EmptyPanel from "$lib/components/common/EmptyPanel.svelte";
  import LoadMore from "$lib/components/common/LoadMore.svelte";
  import Notice from "$lib/components/common/Notice.svelte";
  import { apps as appsApi, describeError } from "$lib/api";
  import { PagedList } from "$lib/state/paged.svelte";
  import { formatDate, formatRelative } from "$lib/utils/format";

  /**
   * Apps signed in to this account with "Sign in with NeuroLink" (one row per token family). Revoking
   * ends the app's tokens at once; the app has to sign in again to keep working.
   */
  /** A page at a time, most recently used first (the server's order). */
  const grants = new PagedList<DashboardAppGrant>((cursor) => appsApi.list({ cursor }));
  const list = $derived(grants.items);
  const loading = $derived(grants.loading || !grants.loaded);
  const error = $derived(grants.loaded ? null : grants.error);
  let notice = $state<string | null>(null);

  let pending = $state<DashboardAppGrant | null>(null);
  let revoking = $state(false);
  let revokeError = $state<string | null>(null);

  const sorted = $derived(list);

  async function load(): Promise<void> {
    await grants.reload();
  }

  function appLabel(grant: DashboardAppGrant): string {
    return grant.deviceName ? `${grant.clientName} on ${grant.deviceName}` : grant.clientName;
  }

  async function revoke(): Promise<void> {
    const grant = pending;
    if (!grant) return;
    revoking = true;
    revokeError = null;
    notice = null;
    try {
      const { revoked } = await appsApi.revoke(grant.id);
      notice = revoked
        ? `Signed out ${appLabel(grant)}. It has to sign in again to keep working.`
        : `${appLabel(grant)} was already signed out.`;
      pending = null;
      await load();
    } catch (e) {
      revokeError = describeError(e);
    } finally {
      revoking = false;
    }
  }

  onMount(() => void load());
</script>

<div class="apps">
  <p class="apps__lead">
    Apps you signed in to with your NeuroLink account. Each one calls this server as you, with your
    keys. Revoke one you no longer use, or one on a device you lost.
  </p>

  {#if notice}<Notice tone="ok">{notice}</Notice>{/if}

  {#if error}
    <Notice tone="err" title="Couldn't load your signed-in apps.">
      {error}
      {#snippet action()}
        <Button text="Retry" variant="ghost" size="sm" onclick={() => void load()} />
      {/snippet}
    </Notice>
  {:else if loading && list.length === 0}
    <div class="skeleton" aria-busy="true"><Shimmer /><Shimmer /></div>
  {:else if sorted.length === 0}
    <EmptyPanel
      icon="key"
      title="No apps signed in"
      body="Apps such as Vaani appear here after you choose “Sign in with NeuroLink” in them, with the device they run on and when they last called the server."
    />
  {:else}
    <ul class="apps__list" aria-busy={loading}>
      {#each sorted as grant (grant.id)}
        <li class="apps__item">
          <span class="apps__who">
            <span class="apps__name">{grant.clientName}</span>
            {#if grant.deviceName}<span class="apps__device">{grant.deviceName}</span>{/if}
          </span>
          <span class="apps__when">
            <span>Last used {formatRelative(grant.lastUsedAt) || "—"}</span>
            <span class="apps__since">Signed in {formatDate(grant.createdAt) || "—"}</span>
          </span>
          <Button
            text="Revoke"
            variant="ghost"
            size="sm"
            onclick={() => {
              revokeError = null;
              pending = grant;
            }}
          />
        </li>
      {/each}
    </ul>
    <LoadMore
      shown={list.length}
      hasMore={grants.hasMore}
      loading={grants.loadingMore}
      error={grants.moreError}
      noun="apps"
      onmore={() => void grants.more()}
    />
  {/if}
</div>

{#if pending}
  <Modal
    header={{ text: "Revoke this app?" }}
    role="alertdialog"
    ariaLabel="Revoke this app"
    ondismiss={() => (pending = null)}
    onoverlayclick={() => (pending = null)}
  >
    {#snippet content()}
      <div class="modal__text">
        <p>
          <strong>{pending ? appLabel(pending) : ""}</strong> is signed out at once: its tokens stop working
          and it has to sign in with NeuroLink again to keep calling this server.
        </p>
        {#if revokeError}<Notice tone="err" title="The app wasn't revoked.">{revokeError}</Notice
          >{/if}
      </div>
    {/snippet}
    {#snippet footerSnippet()}
      <div class="modal__actions">
        <Button text="Cancel" variant="secondary" onclick={() => (pending = null)} />
        <Button
          text="Revoke"
          variant="destructive"
          loading={revoking}
          disabled={revoking}
          onclick={() => void revoke()}
        />
      </div>
    {/snippet}
  </Modal>
{/if}

<style>
  .apps {
    display: grid;
    gap: var(--nl-space-4);
  }
  .apps__lead {
    color: var(--nl-ink-2);
    font-size: var(--nl-text-sm);
  }
  .apps__list {
    list-style: none;
    padding: 0;
    border: 1px solid var(--nl-line);
    border-radius: var(--nl-radius-md);
  }
  .apps__item {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--nl-space-3);
    min-height: var(--nl-row-h);
    padding: var(--nl-space-2) var(--nl-space-2) var(--nl-space-2) var(--nl-space-4);
  }
  .apps__item + .apps__item {
    border-top: 1px solid var(--nl-line);
  }
  .apps__who {
    display: grid;
    min-width: 0;
    line-height: var(--nl-leading-snug);
  }
  .apps__name {
    font-weight: var(--nl-weight-medium);
  }
  .apps__device {
    color: var(--nl-ink-2);
    font-size: var(--nl-text-xs);
    overflow-wrap: anywhere;
  }
  .apps__when {
    display: grid;
    justify-items: end;
    margin-left: auto;
    color: var(--nl-ink-2);
    font-size: var(--nl-text-xs);
    line-height: var(--nl-leading-snug);
  }
  .apps__since {
    color: var(--nl-ink-3);
  }
  .skeleton {
    display: grid;
    gap: var(--nl-space-4);
    --shimmer-height: 14px;
    --shimmer-width: 100%;
    --shimmer-border-radius: var(--nl-radius-xs);
    --shimmer-background: var(--nl-surface-2);
    --shimmer-highlight: var(--nl-surface-3);
    --shimmer-duration: var(--nl-dur-ambient);
  }
  .modal__text {
    display: grid;
    gap: var(--nl-space-3);
    padding: var(--nl-space-2) var(--nl-space-5) var(--nl-space-4);
    color: var(--nl-ink-2);
    font-size: var(--nl-text-sm);
  }
  .modal__text strong {
    color: var(--nl-ink);
  }
  .modal__actions {
    display: flex;
    justify-content: flex-end;
    gap: var(--nl-space-2);
    padding: var(--nl-space-3) var(--nl-space-5) var(--nl-space-5);
  }
</style>
