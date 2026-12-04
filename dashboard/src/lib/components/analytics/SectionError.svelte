<script lang="ts">
  import { Button } from "@juspay/svelte-ui-components";
  import Notice from "$lib/components/common/Notice.svelte";

  type Props = { what: string; error: string; onretry: () => void };
  let { what, error, onretry }: Props = $props();
</script>

<Notice tone="err" title={`Couldn't load ${what}.`}>
  {error}
  {#snippet action()}
    <Button text="Retry" variant="ghost" size="sm" onclick={onretry} />
  {/snippet}
</Notice>
