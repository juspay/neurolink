<script lang="ts">
  import { goto } from "$app/navigation";
  import { page } from "$app/state";
  import AgentEditor from "$lib/components/agents/AgentEditor.svelte";
</script>

<svelte:head>
  <title>New agent · NeuroLink Dashboard</title>
</svelte:head>

<AgentEditor
  initialSkills={page.url.searchParams.getAll("skill").filter(Boolean)}
  onsaved={(agent) => void goto(`/agents/${encodeURIComponent(agent.id)}`, { replaceState: true })}
/>
