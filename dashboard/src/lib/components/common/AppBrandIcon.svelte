<script lang="ts">
  /**
   * A registered app's icon at a fixed square size. The frame never shrinks (`flex: none`, a fixed
   * width and height, no max-width), and the image fits inside it without distortion, so a grid or
   * flex parent cannot squeeze it. macOS icons carry their own transparent margin; `size` is the
   * whole frame, the visible squircle is about four fifths of it.
   */
  type Props = { app: "vaani"; size: number; label?: string };
  let { app, size, label }: Props = $props();

  const SOURCES: Readonly<Record<Props["app"], { x1: string; x2: string }>> = {
    vaani: { x1: "/apps/vaani-icon-128.png", x2: "/apps/vaani-icon-256.png" },
  };
  const source = $derived(
    size <= 32 ? { x1: "/apps/vaani-icon-64.png", x2: SOURCES[app].x1 } : SOURCES[app],
  );
</script>

<span class="brand-icon" style:--brand-icon-size="{size}px">
  <img
    src={source.x1}
    srcset="{source.x1} 1x, {source.x2} 2x"
    alt={label ?? ""}
    width={size}
    height={size}
    decoding="async"
  />
</span>

<style>
  .brand-icon {
    display: inline-block;
    flex: none;
    width: var(--brand-icon-size);
    min-width: var(--brand-icon-size);
    height: var(--brand-icon-size);
    line-height: 0;
  }
  .brand-icon img {
    display: block;
    width: 100%;
    max-width: none;
    height: 100%;
    object-fit: contain;
  }
</style>
