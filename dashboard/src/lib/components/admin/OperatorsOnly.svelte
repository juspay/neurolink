<script lang="ts">
  import { Button } from "@juspay/svelte-ui-components";
  import EmptyPanel from "$lib/components/common/EmptyPanel.svelte";
  import Panel from "$lib/components/common/Panel.svelte";

  /** What a signed-in person who is not an operator sees on an admin route (the server answers 403). */
  type Props = { body?: string };
  let {
    body = "This page shows every user of this server, with their usage, apps and budgets. It is open to the people the server lists as operators; ask one of them if something about your account needs changing.",
  }: Props = $props();
</script>

<Panel>
  <EmptyPanel icon="shield" title="Operators only" {body}>
    {#snippet action()}
      <Button text="Back to Home" variant="secondary" size="sm" href="/" />
    {/snippet}
  </EmptyPanel>
</Panel>
