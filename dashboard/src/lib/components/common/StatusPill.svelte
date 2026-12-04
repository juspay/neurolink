<script lang="ts">
  /**
   * A small status pill. State is carried in the glyph's FORM as well as colour:
   * solid dot = live/ok, triangle = degraded/warn, hollow ring = off/unknown, pulsing dot = in flight.
   */
  type Tone = "ok" | "warn" | "err" | "live" | "neutral";
  type Props = { tone?: Tone; label: string; detail?: string; pulse?: boolean };
  let { tone = "neutral", label, detail, pulse = false }: Props = $props();
</script>

<span class="pill pill--{tone}" class:pill--pulse={pulse}>
  <i class="glyph" aria-hidden="true"></i>
  <span class="label">{label}</span>
  {#if detail}<span class="detail">· {detail}</span>{/if}
</span>

<style>
  .pill {
    display: inline-flex;
    align-items: center;
    gap: var(--nl-space-1);
    height: 22px;
    padding: 0 var(--nl-space-2);
    border-radius: var(--nl-radius-pill);
    background: var(--bg);
    color: var(--fg);
    font-size: var(--nl-text-xs);
    font-weight: var(--nl-weight-medium);
    line-height: 1;
    white-space: nowrap;
  }
  .pill--ok {
    --bg: var(--nl-ok-soft);
    --fg: var(--nl-ok-ink);
    --dot: var(--nl-ok);
  }
  .pill--warn {
    --bg: var(--nl-warn-soft);
    --fg: var(--nl-warn-ink);
    --dot: var(--nl-warn);
  }
  .pill--err {
    --bg: var(--nl-err-soft);
    --fg: var(--nl-err-ink);
    --dot: var(--nl-err);
  }
  .pill--live {
    --bg: var(--nl-live-soft);
    --fg: var(--nl-live-ink);
    --dot: var(--nl-live);
  }
  .pill--neutral {
    --bg: var(--nl-neutral-soft);
    --fg: var(--nl-neutral-ink);
    --dot: var(--nl-ink-3);
  }

  .glyph {
    position: relative;
    width: 8px;
    height: 8px;
    border-radius: 50%;
    background: var(--dot);
  }
  .pill--neutral .glyph {
    background: transparent;
    border: 1.5px solid var(--dot);
  }
  .pill--warn .glyph {
    width: 0;
    height: 0;
    border-radius: 0;
    background: transparent;
    border-left: 4.5px solid transparent;
    border-right: 4.5px solid transparent;
    border-bottom: 8px solid var(--dot);
  }
  .pill--pulse .glyph::after {
    content: "";
    position: absolute;
    inset: -3px;
    border-radius: 50%;
    border: 1.5px solid var(--dot);
    opacity: 0.55;
    animation: pulse var(--nl-dur-ambient) var(--nl-ease-out) infinite;
  }
  @keyframes pulse {
    from {
      transform: scale(0.7);
      opacity: 0.6;
    }
    to {
      transform: scale(1.6);
      opacity: 0;
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .pill--pulse .glyph::after {
      animation: none;
      opacity: 0.35;
    }
  }
  .detail {
    color: var(--fg);
    opacity: 0.85;
    font-weight: var(--nl-weight-regular);
  }
</style>
