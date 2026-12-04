<script lang="ts">
  import { Icon } from "@juspay/svelte-ui-components";
  import { icons, type IconName } from "$lib/icons";

  type Props = { name: IconName; size?: number; label?: string; classes?: string };
  let { name, size = 18, label, classes }: Props = $props();
</script>

<span
  class="app-icon {classes ?? ''}"
  style:--size="{size}px"
  aria-label={label}
  role={label ? "img" : undefined}
>
  <Icon svg={icons[name]} />
</span>

<style>
  .app-icon {
    display: inline-flex;
    flex: none;
    --icon-width: var(--size);
    --icon-height: var(--size);
    --icon-padding: 0;
    --icon-container-paddding: 0;
    line-height: 0;
  }
</style>
