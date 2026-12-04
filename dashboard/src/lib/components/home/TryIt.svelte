<script lang="ts">
  import { Button } from "@juspay/svelte-ui-components";
  import ShowAsCode from "$lib/components/common/ShowAsCode.svelte";
  import { ALL_NAV } from "$lib/nav";

  /** The four doors most people arrive for, each with its SDK/CLI equivalent one click away. */
  const CARDS = [
    {
      id: "chat",
      title: "Talk to any model",
      cta: "Open chat",
      primary: true,
      sdk: `import { NeuroLink } from "@juspay/neurolink";\n\nconst neurolink = new NeuroLink();\nconst result = await neurolink.generate({\n  input: { text: "Summarise this refund policy" },\n  provider: "anthropic",\n});\nconsole.log(result.content);`,
      cli: `neurolink generate "Summarise this refund policy" --provider anthropic`,
    },
    {
      id: "agents",
      title: "Build an agent",
      cta: "New agent",
      primary: false,
      sdk: `const agent = await neurolink.createAgent({\n  name: "Refund triage",\n  systemPrompt: "You triage refund requests…",\n  provider: "anthropic",\n  tools: ["search_knowledge_base"],\n});\nconst reply = await agent.run("Order 4412 was charged twice");`,
      cli: `neurolink agent run refund-triage "Order 4412 was charged twice"`,
    },
    {
      id: "decide",
      title: "Ask typed questions",
      cta: "Try decide",
      primary: false,
      sdk: `const answer = await neurolink.decide({\n  state: ticket,\n  questions: {\n    refund: { type: "boolean", question: "Is a refund due?" },\n    urgency: { type: "score", question: "How urgent?", levels: 5 },\n  },\n});`,
      cli: `neurolink decide ./ticket.json --question refund:boolean:"Is a refund due?"`,
    },
    {
      id: "voice",
      title: "Transcribe live",
      cta: "Start listening",
      primary: false,
      sdk: `const result = await neurolink.transcribe("./call.wav", {\n  language: "hi",\n  dictionary: ["UPI", "Acme"],\n});\nconsole.log(result.text);`,
      cli: `neurolink transcribe ./call.wav --language hi`,
    },
  ];

  const items = $derived(CARDS.map((c) => ({ ...c, nav: ALL_NAV.find((n) => n.id === c.id)! })));
</script>

<section class="try" aria-label="Try it">
  {#each items as card (card.id)}
    <article class="card">
      <span class="card__kind">{card.nav.label}</span>
      <h3 class="card__title">{card.title}</h3>
      <p class="card__copy">{card.nav.blurb}</p>
      <div class="card__foot">
        <Button
          text={card.cta}
          variant={card.primary ? "primary" : "secondary"}
          href={card.nav.href}
        />
        <ShowAsCode sdk={card.sdk} cli={card.cli} />
      </div>
    </article>
  {/each}
</section>

<style>
  .try {
    display: grid;
    grid-template-columns: repeat(4, minmax(0, 1fr));
    gap: var(--nl-space-4);
  }
  .card {
    display: flex;
    flex-direction: column;
    gap: var(--nl-space-1);
    padding: var(--nl-space-4) var(--nl-space-5);
    background: var(--nl-surface);
    border: 1px solid var(--nl-line);
    border-radius: var(--nl-radius-lg);
    box-shadow: var(--nl-shadow-1);
  }
  .card__kind {
    color: var(--nl-ink-3);
    font-size: var(--nl-text-xs);
    font-weight: var(--nl-weight-medium);
  }
  .card__title {
    font-size: var(--nl-text-md);
  }
  .card__copy {
    color: var(--nl-ink-2);
    font-size: var(--nl-text-sm);
  }
  .card__foot {
    display: grid;
    grid-template-columns: auto 1fr;
    align-items: center;
    gap: var(--nl-space-2);
    margin-top: auto;
    padding-top: var(--nl-space-3);
  }
  .card__foot :global(.show-code__toggle) {
    justify-self: end;
  }
  @media (max-width: 1100px) {
    .try {
      grid-template-columns: repeat(2, minmax(0, 1fr));
    }
  }
  @media (max-width: 560px) {
    .try {
      grid-template-columns: 1fr;
    }
  }
</style>
