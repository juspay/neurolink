<script lang="ts">
  import { page } from "$app/state";
  import { replaceState } from "$app/navigation";
  import PageHeader from "$lib/components/common/PageHeader.svelte";
  import SkillsBrowser from "$lib/components/skills/SkillsBrowser.svelte";

  // `/skills?skill=<name>` opens that skill's detail, so a link can point straight at one.
  let selected = $state<string | null>(page.url.searchParams.get("skill"));

  function select(name: string | null): void {
    selected = name;
    const url = new URL(page.url);
    if (name) url.searchParams.set("skill", name);
    else url.searchParams.delete("skill");
    replaceState(url, {});
  }
</script>

<svelte:head>
  <title>Skills · NeuroLink Dashboard</title>
</svelte:head>

<div class="nl-page">
  <PageHeader
    title="Skills"
    lead="Instruction packs the model can search and load on demand: it sees each skill's name and description, and reads the full steps only when one applies."
  />

  <SkillsBrowser {selected} onselect={select} />
</div>
