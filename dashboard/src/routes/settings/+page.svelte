<script lang="ts">
  import { KeyValue, ThemeSwitcher, Toggle } from "@juspay/svelte-ui-components";
  import PageHeader from "$lib/components/common/PageHeader.svelte";
  import Panel from "$lib/components/common/Panel.svelte";
  import OwnKeys from "$lib/components/settings/OwnKeys.svelte";
  import SignedInApps from "$lib/components/settings/SignedInApps.svelte";
  import { preferences } from "$lib/state/preferences.svelte";
  import { session } from "$lib/state/session.svelte";
  import { budgetRemaining, hasDailyLimit } from "$lib/utils/budget";
  import { formatUsd } from "$lib/utils/format";

  const user = $derived(session.user);
  const budget = $derived(session.budget);
  const server = $derived(session.info?.server);
  const limited = $derived(hasDailyLimit(budget));
</script>

<svelte:head>
  <title>Settings · NeuroLink Dashboard</title>
</svelte:head>

<div class="nl-page settings">
  <PageHeader title="Settings" lead="Your account, your keys, and how the dashboard looks." />

  <Panel title="Account">
    {#if user}
      <KeyValue
        columns={2}
        items={[
          { label: "Name", value: user.name },
          { label: "Email", value: user.email },
          {
            label: "Role",
            value: user.operator ? "Operator — can register MCP servers" : "Member",
          },
          { label: "Server", value: server ? `NeuroLink ${server.version}` : null },
        ]}
      />
    {/if}
  </Panel>

  <Panel
    title={limited ? "Daily budget" : "Spend today"}
    hint={limited ? "house keys, resets 00:00 UTC" : "house keys, since 00:00 UTC"}
  >
    {#if budget && hasDailyLimit(budget)}
      <KeyValue
        columns={3}
        items={[
          { label: "Allowance", value: formatUsd(budget.dailyLimitUsd) },
          { label: "Spent today", value: formatUsd(budget.spentUsd, true) },
          { label: "Remaining", value: formatUsd(budgetRemaining(budget), true) },
        ]}
      />
      <p class="fine">
        Calls made with your own keys (below) are never counted. The allowance is set by the server
        operator{budget.limitSource === "user" ? " for your account" : ""}.
      </p>
    {:else if budget}
      <KeyValue
        columns={3}
        items={[{ label: "Spent today", value: formatUsd(budget.spentUsd, true) }]}
      />
      <p class="fine">Calls made with your own keys (below) are not counted.</p>
    {/if}
  </Panel>

  <Panel title="Own provider keys" hint="encrypted, per account">
    <OwnKeys />
  </Panel>

  <Panel title="Signed-in apps" hint="Sign in with NeuroLink">
    <SignedInApps />
  </Panel>

  <Panel title="Appearance">
    <div class="appearance">
      <div class="pref">
        <span class="pref__label">Theme</span>
        <ThemeSwitcher
          mode="segment"
          value={preferences.theme}
          storageKey="nl.theme"
          onchange={(value: string) => preferences.setTheme(value as "light" | "dark" | "system")}
        />
      </div>
      <div class="pref">
        <span class="pref__label">Developer mode</span>
        <Toggle
          checked={preferences.developerMode}
          text="Compact density and advanced controls on every surface"
          inputRole="switch"
          onclick={(on: boolean) => preferences.setDeveloperMode(on)}
        />
      </div>
    </div>
  </Panel>
</div>

<style>
  .settings {
    max-width: 920px;
    margin-inline: 0;
  }
  .fine {
    margin-top: var(--nl-space-3);
    color: var(--nl-ink-3);
    font-size: var(--nl-text-xs);
  }
  .appearance {
    display: grid;
    gap: var(--nl-space-5);
  }
  .pref {
    display: grid;
    gap: var(--nl-space-2);
    justify-items: start;
  }
  .pref__label {
    color: var(--nl-ink-2);
    font-size: var(--nl-text-xs);
    font-weight: var(--nl-weight-medium);
  }
</style>
