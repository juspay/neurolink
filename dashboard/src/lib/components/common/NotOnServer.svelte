<script lang="ts">
  import Notice from "./Notice.svelte";

  type Props = { feature: string };
  let { feature }: Props = $props();
</script>

<Notice tone="info" title="{feature} isn't on this server yet.">
  The NeuroLink server you are signed in to does not serve {feature} yet. Everything else in the dashboard
  works; this page will light up when the server adds it.
</Notice>
