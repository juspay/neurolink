<script lang="ts">
  /**
   * Settings — Vaani's SettingsView, minus what only a Mac has: the dictation key (Space here),
   * script policy, speech engine (only the engines this server reports, plus Whistle in the
   * browser), language, clean-up, formatting with smart format, the app the text is for, output
   * languages, sounds, and what this browser keeps. Every change is saved for the signed-in user.
   */
  import { Button, ChipInput, Input, Select, Toggle } from "@juspay/svelte-ui-components";
  import Notice from "$lib/components/common/Notice.svelte";
  import Panel from "$lib/components/common/Panel.svelte";
  import StatusPill from "$lib/components/common/StatusPill.svelte";
  import { dictation } from "$lib/state/dictation.svelte";
  import { recordingsSize, RECORDINGS_CAP_BYTES } from "./recordings";
  import ChoiceCard from "./ChoiceCard.svelte";
  import SettingRow from "./SettingRow.svelte";
  import {
    FORMAT_TARGETS,
    LANGUAGE_CHOICES,
    MAX_OUTPUT_LANGUAGES,
    SCRIPT_POLICIES,
    WHISTLE_ENGINE,
    type FormatTarget,
    type ScriptPolicy,
  } from "./vaani";

  const s = $derived(dictation.settings);
  let outputs = $state<string[]>([]);
  let outputError = $state<string | null>(null);
  let appName = $state("");
  let stored = $state<number | null>(null);

  $effect(() => {
    outputs = [...dictation.settings.outputLanguages];
    appName = dictation.settings.appName;
  });

  $effect(() => {
    void dictation.kept;
    void recordingsSize(dictation.userId ?? "anon").then((n) => (stored = n));
  });

  const languageItems = LANGUAGE_CHOICES.map((l) => ({ id: l.code || "auto", label: l.name }));
  const chosenMissing = $derived(
    dictation.capsState === "ok" &&
      s.engine !== WHISTLE_ENGINE &&
      !dictation.serverEngines.has(s.engine),
  );
  const decision = $derived(dictation.caps?.correction.decision ?? null);
  const rewrite = $derived(dictation.caps?.correction.rewrite ?? null);

  const TAG = /^(?:source|[A-Za-z]{2,3}(?:-[A-Za-z]{4})?(?:-(?:[A-Za-z]{2}|\d{3}))?)$/u;

  function setOutputs(values: string[]): void {
    const tags = [...new Set(values.map((v) => v.trim()).filter(Boolean))];
    const bad = tags.find((t) => !TAG.test(t));
    if (bad) {
      outputError = `"${bad}" is not a language tag. Use one like es, fr-CA or hi-Latn.`;
      outputs = [...s.outputLanguages];
      return;
    }
    if (tags.length > MAX_OUTPUT_LANGUAGES) {
      outputError = `At most ${MAX_OUTPUT_LANGUAGES} output languages.`;
      outputs = [...s.outputLanguages];
      return;
    }
    outputError = null;
    dictation.update({ outputLanguages: tags });
  }

  function mb(n: number): string {
    return `${(n / 1024 / 1024).toFixed(1)} MB`;
  }
</script>

<div class="settings">
  <section class="block">
    <h3>Dictation key</h3>
    <p class="note">
      Hold Space on the Dictate page to talk; let go and the text is written and copied.
    </p>
    <Panel>
      <SettingRow
        title="Double-tap for hands-free"
        detail="Tap Space twice to keep listening without holding it. Tap once more to finish."
      >
        {#snippet control()}
          <Toggle
            inputRole="switch"
            ariaLabel="Double-tap for hands-free"
            checked={s.doubleTapHandsFree}
            onclick={(v) => dictation.update({ doubleTapHandsFree: v })}
          />
        {/snippet}
      </SettingRow>
      <SettingRow
        title="Copy each dictation"
        detail="Puts the finished text on the clipboard, ready to paste where you want it."
      >
        {#snippet control()}
          <Toggle
            inputRole="switch"
            ariaLabel="Copy each dictation"
            checked={s.autoCopy}
            onclick={(v) => dictation.update({ autoCopy: v })}
          />
        {/snippet}
      </SettingRow>
      <SettingRow title="Sounds" detail="A soft tick when listening starts and stops.">
        {#snippet control()}
          <Toggle
            inputRole="switch"
            ariaLabel="Sounds"
            checked={s.sounds}
            onclick={(v) => dictation.update({ sounds: v })}
          />
        {/snippet}
      </SettingRow>
    </Panel>
  </section>

  <section class="block">
    <h3>How Indian languages are written</h3>
    <p class="note">
      The engine hears the language per sentence. This decides the script it writes; it never
      translates.
    </p>
    <div class="cards cards--3" role="radiogroup" aria-label="Script">
      {#each SCRIPT_POLICIES as p (p.id)}
        <ChoiceCard
          title={p.title}
          detail={p.detail}
          example={p.example}
          selected={s.script === p.id}
          onselect={() => dictation.update({ script: p.id as ScriptPolicy })}
        />
      {/each}
    </div>
  </section>

  <section class="block">
    <div class="block__head">
      <h3>Speech engine</h3>
      {#if dictation.capsState === "ok"}
        <StatusPill
          tone="ok"
          label="Server connected"
          detail={`${dictation.serverEngines.size} engine${dictation.serverEngines.size === 1 ? "" : "s"}`}
        />
      {:else if dictation.capsState === "failed"}
        <StatusPill tone="err" label="Server unreachable" />
      {:else}
        <StatusPill tone="neutral" label="Checking" pulse />
      {/if}
      <Button
        variant="ghost"
        size="sm"
        text="Check again"
        onclick={() => void dictation.loadCapabilities()}
      />
    </div>
    {#if dictation.capsState === "failed" && dictation.capsProblem}
      <Notice tone="err" title={dictation.capsProblem.title}>{dictation.capsProblem.message}</Notice
      >
    {/if}
    {#if chosenMissing}
      <Notice tone="warn" title="Not on this server.">
        "{s.engine}" is not one of this server's engines, so dictation uses {dictation.engineLabel(
          dictation.engine,
        )}.
      </Notice>
    {/if}
    <div class="cards cards--2" role="radiogroup" aria-label="Speech engine">
      {#each dictation.engines as e (e.id)}
        <ChoiceCard
          title={e.label}
          detail={e.detail}
          badge={e.source === "browser"
            ? dictation.whistleStatus === "ready"
              ? "on device · ready"
              : dictation.whistleStatus === "loading"
                ? "on device · loading"
                : dictation.whistleStatus === "failed"
                  ? "on device · failed"
                  : "on device"
            : dictation.caps?.default === e.id
              ? "server default"
              : undefined}
          selected={dictation.engine === e.id}
          onselect={() => dictation.update({ engine: e.id })}
        />
      {/each}
    </div>
    {#if dictation.engine === WHISTLE_ENGINE && dictation.whistleStatus === "failed"}
      <Notice tone="err" title="Whistle could not load.">{dictation.whistleDetail}</Notice>
    {/if}
    <Panel>
      <SettingRow
        title="Language"
        detail="Leave on automatic for mixed speech; pin one if short clips come out in the wrong language."
      >
        {#snippet control()}
          <div class="select">
            <Select
              items={languageItems}
              value={[s.language || "auto"]}
              ariaLabel="Language"
              onchange={(v) => dictation.update({ language: v[0] && v[0] !== "auto" ? v[0] : "" })}
            />
          </div>
        {/snippet}
      </SettingRow>
      <SettingRow
        title="Clean up as you speak"
        detail="Drops “umm”, false starts and repeats. Your words and slang stay."
      >
        {#snippet control()}
          <Toggle
            inputRole="switch"
            ariaLabel="Clean up as you speak"
            checked={s.cleanup}
            onclick={(v) => dictation.update({ cleanup: v })}
          />
        {/snippet}
      </SettingRow>
      <SettingRow
        title="Correction models"
        detail={dictation.caps
          ? `Dictionary guard: ${decision ? `${decision.provider} · ${decision.model}` : "none (terms applied as is)"}. Rewrite: ${rewrite?.provider ? `${rewrite.provider}${rewrite.model ? ` · ${rewrite.model}` : ""}` : "the server's default model"}.`
          : "Reported by the server once it answers."}
      >
        {#snippet control()}<span></span>{/snippet}
      </SettingRow>
    </Panel>
  </section>

  <section class="block">
    <h3>Formatting</h3>
    <p class="note">
      The server formats for where the text goes. Say "new line", "new paragraph", "bullet point",
      "comma" or "full stop" anywhere; in Terminal and Code also "dot slash", "dash dash", "pipe",
      "equals" and more.
    </p>
    <Panel>
      <SettingRow title="Format for where the text goes" detail="Off writes plain text.">
        {#snippet control()}
          <Toggle
            inputRole="switch"
            ariaLabel="Format for where the text goes"
            checked={s.formatting}
            onclick={(v) => dictation.update({ formatting: v })}
          />
        {/snippet}
      </SettingRow>
      {#if s.formatting}
        <SettingRow
          title="Write by meaning"
          detail="Named items become a list, steps a numbered list, topics paragraphs; “twenty five percent” → 25%, “support at example dot com” → support@example.com. Adds about 2–4 s. Off keeps only spoken commands and style, which is instant."
        >
          {#snippet control()}
            <Toggle
              inputRole="switch"
              ariaLabel="Write by meaning"
              checked={s.smartFormat}
              onclick={(v) => dictation.update({ smartFormat: v })}
            />
          {/snippet}
        </SettingRow>
      {/if}
    </Panel>
    {#if s.formatting}
      <div class="cards cards--3" role="radiogroup" aria-label="Where the text goes">
        {#each FORMAT_TARGETS as t (t.id)}
          <ChoiceCard
            title={t.label}
            detail={t.detail}
            selected={s.target === t.id}
            onselect={() => dictation.update({ target: t.id as FormatTarget })}
          />
        {/each}
      </div>
    {/if}
  </section>

  <section class="block">
    <h3>The app you are writing for</h3>
    <p class="note">
      A browser cannot see the app you will paste into, so name it here; only the name is sent.
    </p>
    <Panel>
      <SettingRow title="App" detail="Slack, Gmail, VS Code… Used for the context and the format.">
        {#snippet control()}
          <div class="input">
            <Input
              bind:value={appName}
              placeholder="e.g. Slack"
              ariaLabel="App name"
              maxLength={100}
              onfocusout={() => dictation.update({ appName: appName.trim() })}
            />
          </div>
        {/snippet}
      </SettingRow>
      <SettingRow
        title="Tell the server which app I'm in"
        detail="Sends only the app's name, so the text is formatted for it."
      >
        {#snippet control()}
          <Toggle
            inputRole="switch"
            ariaLabel="Tell the server which app I'm in"
            checked={s.appContext}
            onclick={(v) => dictation.update({ appContext: v })}
          />
        {/snippet}
      </SettingRow>
    </Panel>
  </section>

  <section class="block">
    <h3>Output languages</h3>
    <p class="note">
      Optional. Each dictation is also written in up to {MAX_OUTPUT_LANGUAGES} other languages (BCP-47
      tags: es, fr-CA, hi-Latn). The original is never replaced.
    </p>
    <Panel>
      <ChipInput
        bind:values={outputs}
        ariaLabel="Output languages"
        placeholder="Add a tag and press Enter"
        onchange={setOutputs}
      />
      {#if outputError}<p class="err">{outputError}</p>{/if}
    </Panel>
  </section>

  <section class="block">
    <h3>Your data</h3>
    <Panel>
      <SettingRow
        title="Kept in this browser"
        detail={`History (${dictation.history.length} of 500), the dictionary (${dictation.dictionary.length} terms) and recordings for playback and retry (${stored === null ? "…" : mb(stored)} of ${mb(RECORDINGS_CAP_BYTES)}, oldest dropped first) — for this account only.`}
      >
        {#snippet control()}
          <Button
            variant="ghost"
            size="sm"
            text="Clear history"
            disabled={!dictation.history.length}
            onclick={() => dictation.clearHistory()}
          />
        {/snippet}
      </SettingRow>
    </Panel>
    {#if dictation.storageNote}<Notice tone="warn" title="Not saved."
        >{dictation.storageNote}</Notice
      >{/if}
  </section>
</div>

<style>
  .settings {
    display: grid;
    gap: var(--nl-space-8);
    max-width: 880px;
  }
  .block {
    display: grid;
    gap: var(--nl-space-3);
  }
  .block h3 {
    font-size: var(--nl-text-md);
  }
  .block__head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--nl-space-2) var(--nl-space-3);
  }
  .note {
    font-size: var(--nl-text-sm);
    color: var(--nl-ink-2);
    margin-top: calc(-1 * var(--nl-space-2));
  }
  .cards {
    display: grid;
    gap: var(--nl-space-3);
  }
  .cards--2 {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  .cards--3 {
    grid-template-columns: repeat(3, minmax(0, 1fr));
  }
  .select {
    min-width: 220px;
  }
  .input {
    --input-width: 220px;
    --input-margin: 0;
  }
  .err {
    margin-top: var(--nl-space-2);
    font-size: var(--nl-text-xs);
    color: var(--nl-err-ink);
  }
  @media (max-width: 760px) {
    .cards--2,
    .cards--3 {
      grid-template-columns: minmax(0, 1fr);
    }
    .select {
      min-width: 0;
    }
    .input {
      --input-width: 100%;
    }
  }
</style>
