<script lang="ts">
  import { Snippet as CodeSnippet } from "@juspay/svelte-ui-components";

  /** Developer mode: the wire object exactly as the server sent it, copyable. Hidden in Explorer mode by the caller. */
  type Props = { label: string; value: unknown };
  let { label, value }: Props = $props();

  const text = $derived.by(() => {
    try {
      return JSON.stringify(value, null, 2) ?? "undefined";
    } catch {
      return String(value);
    }
  });
</script>

<div class="raw">
  <span class="raw__label">Raw · {label}</span>
  <CodeSnippet {text} prompt="" multiline={true} />
</div>

<style>
  .raw {
    display: grid;
    gap: var(--nl-space-2);
    min-width: 0;
    --snippet-code-max-height: 320px;
  }
  .raw__label {
    color: var(--nl-ink-3);
    font-size: var(--nl-text-2xs);
    font-weight: var(--nl-weight-medium);
    letter-spacing: var(--nl-tracking-caps);
    text-transform: uppercase;
  }
</style>
