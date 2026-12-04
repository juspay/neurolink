<script lang="ts">
  import type { Snippet } from "svelte";
  import Rail from "./Rail.svelte";
  import TopBar from "./TopBar.svelte";

  type Props = { children: Snippet };
  let { children }: Props = $props();

  /** The rail is a fixed column on wide screens and an off-canvas drawer under 900px. */
  let drawerOpen = $state(false);
  const close = () => (drawerOpen = false);
</script>

<svelte:window onkeydown={(e) => e.key === "Escape" && drawerOpen && close()} />

<div class="shell" class:shell--drawer-open={drawerOpen}>
  <aside class="shell__rail">
    <div class="shell__rail-sticky">
      <Rail onnavigate={close} />
    </div>
  </aside>
  <button
    class="shell__backdrop"
    type="button"
    tabindex="-1"
    aria-label="Close navigation"
    onclick={close}
  ></button>

  <div class="shell__main">
    <TopBar onmenu={() => (drawerOpen = true)} />
    <main id="main" class="shell__content">
      {@render children()}
    </main>
  </div>
</div>

<style>
  .shell {
    display: grid;
    grid-template-columns: var(--nl-rail-w) minmax(0, 1fr);
    min-height: 100dvh;
  }
  /* The column carries the rail's ground for the full page height; the nav inside sticks to the viewport. */
  .shell__rail {
    background: var(--nl-rail-bg);
    border-right: 1px solid var(--nl-rail-line);
    z-index: var(--nl-z-rail);
  }
  .shell__rail-sticky {
    position: sticky;
    top: 0;
    height: 100dvh;
  }
  .shell__backdrop {
    display: none;
  }
  .shell__main {
    display: flex;
    flex-direction: column;
    min-width: 0;
  }
  .shell__content {
    flex: 1;
    display: flex;
    flex-direction: column;
  }

  @media (max-width: 900px) {
    .shell {
      grid-template-columns: minmax(0, 1fr);
    }
    .shell__rail {
      position: fixed;
      inset: 0 auto 0 0;
      width: min(var(--nl-rail-w), 86vw);
      transform: translateX(-100%);
      transition: transform var(--nl-dur) var(--nl-ease-out);
      box-shadow: none;
    }
    .shell__rail-sticky {
      position: static;
      height: 100%;
    }
    .shell--drawer-open .shell__rail {
      transform: none;
      box-shadow: var(--nl-shadow-3);
    }
    .shell__backdrop {
      display: block;
      position: fixed;
      inset: 0;
      border: 0;
      padding: 0;
      background: var(--nl-overlay);
      opacity: 0;
      pointer-events: none;
      transition: opacity var(--nl-dur) var(--nl-ease-out);
      z-index: calc(var(--nl-z-rail) - 1);
    }
    .shell--drawer-open .shell__backdrop {
      opacity: 1;
      pointer-events: auto;
    }
  }
</style>
