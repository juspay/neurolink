<script lang="ts">
  import type { DashboardAdminBudgetInput } from "@nl-types";
  import { untrack } from "svelte";
  import { Button, Input, Modal, Radio } from "@juspay/svelte-ui-components";
  import Notice from "$lib/components/common/Notice.svelte";
  import { describeError } from "$lib/api";
  import { admin } from "$lib/api/admin";
  import { describeBudgetLimit } from "$lib/utils/budget";
  import { formatUsd } from "$lib/utils/format";
  import { displayName, grantLabel, type AdminAction } from "./adminActions";

  /**
   * The confirm step behind every operator action on a user: edit the daily budget, revoke app tokens
   * (one grant or all), disable or enable the account. The server's refusal (an operator disabling
   * themself, a bad amount) is shown inside the dialog, and `ondone` gets one line to show on the page.
   */
  type Props = {
    action: AdminAction | null;
    onclose: () => void;
    ondone: (message: string) => void | Promise<void>;
  };
  let { action, onclose, ondone }: Props = $props();

  const MAX_DAILY_USD = 10_000;

  /** A Radio group's value: "default", "none" or "limit". */
  let mode = $state("default");
  let amount = $state("");
  let busy = $state(false);
  let error = $state<string | null>(null);

  // Each new action starts from the user's current setting; the reset itself must not become a dependency.
  $effect(() => {
    const current = action;
    untrack(() => {
      busy = false;
      error = null;
      if (current?.kind === "budget") {
        const override = current.user.budgetOverride;
        mode = override?.mode ?? "default";
        amount =
          override?.mode === "limit"
            ? String(override.dailyUsd)
            : current.user.budget.dailyLimitUsd !== null
              ? String(current.user.budget.dailyLimitUsd)
              : "";
      }
    });
  });

  const name = $derived(action ? displayName(action.user) : "");
  const parsedAmount = $derived(Number(amount.trim()));
  const amountValid = $derived(
    amount.trim() !== "" &&
      Number.isFinite(parsedAmount) &&
      parsedAmount >= 0 &&
      parsedAmount <= MAX_DAILY_USD,
  );
  const defaultHint = $derived.by(() => {
    const budget = action?.user.budget;
    if (!budget || budget.limitSource === "user") return "the server-wide setting";
    return budget.dailyLimitUsd === null
      ? "currently no limit"
      : `currently ${formatUsd(budget.dailyLimitUsd)}/day`;
  });

  const header = $derived.by(() => {
    if (!action) return "";
    if (action.kind === "budget") return `Daily budget for ${name}`;
    if (action.kind === "revoke") return action.grant ? "Revoke this app?" : "Revoke every app?";
    return action.user.disabled ? `Enable ${name}?` : `Disable ${name}?`;
  });
  const confirmText = $derived.by(() => {
    if (!action) return "";
    if (action.kind === "budget") return "Save budget";
    if (action.kind === "revoke") return action.grant ? "Revoke" : "Revoke all";
    return action.user.disabled ? "Enable" : "Disable";
  });
  const destructive = $derived(
    action !== null &&
      (action.kind === "revoke" || (action.kind === "status" && !action.user.disabled)),
  );
  const canConfirm = $derived(
    !busy && action !== null && (action.kind !== "budget" || mode !== "limit" || amountValid),
  );

  function close(): void {
    if (!busy) onclose();
  }

  async function confirm(): Promise<void> {
    const current = action;
    if (!current || !canConfirm) return;
    busy = true;
    error = null;
    try {
      const who = displayName(current.user);
      if (current.kind === "budget") {
        const input: DashboardAdminBudgetInput =
          mode === "limit"
            ? { mode: "limit", dailyUsd: parsedAmount }
            : mode === "none"
              ? { mode: "none" }
              : { mode: "default" };
        const status = await admin.setBudget(current.user.id, input);
        const override =
          input.mode === "default"
            ? undefined
            : input.mode === "none"
              ? ({ mode: "none" } as const)
              : ({ mode: "limit", dailyUsd: input.dailyUsd } as const);
        await ondone(`Budget for ${who}: ${describeBudgetLimit(status, override)}.`);
      } else if (current.kind === "revoke") {
        const { revoked } = await admin.revokeApps(current.user.id, current.grant?.id);
        await ondone(
          revoked === 0
            ? `${who} had no app tokens left to revoke.`
            : `Revoked ${revoked} app token${revoked === 1 ? "" : "s"} of ${who}.`,
        );
      } else {
        const result = await admin.setDisabled(current.user.id, !current.user.disabled);
        await ondone(
          result.disabled
            ? `Disabled ${who}${result.revokedApps ? ` and revoked ${result.revokedApps} app${result.revokedApps === 1 ? "" : "s"}` : ""}.`
            : `Enabled ${who}. They can sign in again.`,
        );
      }
    } catch (e) {
      error = describeError(e);
    } finally {
      busy = false;
    }
  }
</script>

{#if action}
  <Modal
    header={{ text: header }}
    role={action.kind === "budget" ? "dialog" : "alertdialog"}
    ariaLabel={header}
    ondismiss={close}
    onoverlayclick={close}
  >
    {#snippet content()}
      <div class="dialog">
        {#if action?.kind === "budget"}
          <p>
            House-key spend for <strong>{name}</strong> per UTC day. Calls on their own keys are
            never counted. Today: {formatUsd(action.user.budget.spentUsd, true)} spent.
          </p>
          <div class="modes" role="radiogroup" aria-label="Budget">
            <Radio
              name="budget-mode"
              value="default"
              bind:selectedValue={mode}
              text={`Server default (${defaultHint})`}
            />
            <Radio name="budget-mode" value="none" bind:selectedValue={mode} text="No limit" />
            <Radio
              name="budget-mode"
              value="limit"
              bind:selectedValue={mode}
              text="A daily limit for this user"
            />
          </div>
          {#if mode === "limit"}
            <div class="amount">
              <Input
                label="Daily limit (USD)"
                bind:value={amount}
                inputMode="decimal"
                placeholder="2.00"
                maxLength={10}
                onErrorMessage={amount.trim() && !amountValid
                  ? `A number from 0 to ${formatUsd(MAX_DAILY_USD)}`
                  : null}
                forceError={amount.trim() !== "" && !amountValid}
              />
            </div>
          {/if}
        {:else if action?.kind === "revoke"}
          {#if action.grant}
            <p>
              <strong>{grantLabel(action.grant)}</strong> is signed out of {name}'s account at once:
              its tokens stop working and it has to sign in with NeuroLink again.
            </p>
          {:else}
            <p>
              Every app signed in to <strong>{name}</strong>'s account ({action.user.apps.length})
              is signed out at once. The person can still use the dashboard, and an app can sign in
              again.
            </p>
          {/if}
        {:else if action?.kind === "status"}
          {#if action.user.disabled}
            <p>
              <strong>{name}</strong> can sign in to the dashboard again. Apps that were revoked when
              the account was disabled stay signed out until they sign in again.
            </p>
          {:else}
            <p>
              <strong>{name}</strong> can no longer sign in or call this server, and every signed-in
              app ({action.user.apps.length}) is revoked. You can enable the account again later.
            </p>
          {/if}
        {/if}
        {#if error}<Notice tone="err" title="Not changed.">{error}</Notice>{/if}
      </div>
    {/snippet}
    {#snippet footerSnippet()}
      <div class="actions">
        <Button text="Cancel" variant="secondary" disabled={busy} onclick={close} />
        <Button
          text={confirmText}
          variant={destructive ? "destructive" : "primary"}
          loading={busy}
          disabled={!canConfirm}
          onclick={() => void confirm()}
        />
      </div>
    {/snippet}
  </Modal>
{/if}

<style>
  .dialog {
    display: grid;
    gap: var(--nl-space-3);
    max-width: 52ch;
    padding: var(--nl-space-2) var(--nl-space-5) var(--nl-space-4);
    color: var(--nl-ink-2);
    font-size: var(--nl-text-sm);
  }
  .dialog strong {
    color: var(--nl-ink);
  }
  .modes {
    display: grid;
    gap: var(--nl-space-2);
    --radio-text-font-size: var(--nl-text-sm);
    --radio-text-color: var(--nl-ink);
  }
  .amount {
    --input-width: 100%;
    --input-margin: 0;
    --input-container-margin: 0;
  }
  .actions {
    display: flex;
    justify-content: flex-end;
    gap: var(--nl-space-2);
    padding: var(--nl-space-3) var(--nl-space-5) var(--nl-space-5);
  }
</style>
