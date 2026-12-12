import { existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { KnowledgeBase } from "../src/ai/rag.js";
import { TicketRag, isVague, loadEmbedder, loadIntents, type TicketIntent } from "../src/ai/ticketRag.js";
import type { Embedder } from "../src/ai/embed.js";
import { PARAPHRASES } from "../scripts/eval-ticket-rag.js";

const KB = join(process.cwd(), "kb");
const MODEL = join(process.cwd(), "models", "potion-base-8M");

// A toy embedder: one dimension per keyword group, so the dense side can be tested without model files.
const GROUPS = [/certif|letter|lor/i, /deposit|refund/i, /login|ems|password|account/i, /handover/i];
const toy: Embedder = {
  dim: GROUPS.length,
  embed(t: string) {
    const v = new Float32Array(GROUPS.map((g) => (g.test(t) ? 1 : 0)));
    const n = Math.hypot(...v) || 1;
    return v.map((x) => x / n);
  },
};
const intents: TicketIntent[] = [
  { id: "completion_letter", label: "Completion letter", action: "after handover", examples: ["completion certificate", "LOR request"] },
  { id: "deposit_refund", label: "Deposit", action: "escalate", examples: ["security deposit refund"] },
  { id: "account_access", label: "EMS login", action: "ask details", examples: ["cannot login to EMS"] },
  { id: "handover_meeting", label: "Handover", action: "ask preferred day", examples: ["handover meeting"] },
];
const empty = new KnowledgeBase([]);

describe("ticket RAG (hybrid BM25 + embeddings)", () => {
  it("classifies by the best example, with BM25 alone when there is no model", () => {
    const lexOnly = new TicketRag(intents, empty, null);
    expect(lexOnly.hybrid).toBe(false);
    expect(lexOnly.classify("I need my completion certificate")?.intent.id).toBe("completion_letter");
    expect(lexOnly.classify("weather is nice today")).toBeNull();
  });
  it("the dense side matches meaning the words alone miss", () => {
    const rag = new TicketRag(intents, empty, toy);
    // "password" shares no word with "cannot login to EMS", only meaning (same toy group)
    expect(rag.classify("my password is wrong")?.intent.id).toBe("account_access");
  });
  it("a ticket asking two things reports the second type too", () => {
    const rag = new TicketRag(intents, empty, toy);
    const c = rag.classify("completion certificate and security deposit refund", { wLex: 0.5, minFused: 0.3, minMargin: 0, alsoWithin: 0.5 });
    expect([c!.intent.id, ...c!.also.map((a) => a.id)].sort()).toEqual(["completion_letter", "deposit_refund"]);
  });
  it("unsure (null) when two different types score too close", () => {
    const rag = new TicketRag(intents, empty, toy);
    expect(rag.classify("handover and deposit", { wLex: 0, minFused: 0.1, minMargin: 0.2 })).toBeNull();
  });
  it("a ticket that names no topic (\"Internship\", \"query\") is unsure", () => {
    expect(isVague("Internship")).toBe(true);
    expect(isVague("Regarding internship query")).toBe(true);
    expect(isVague("Internship completion certificate")).toBe(false);
    expect(new TicketRag(intents, empty, toy).classify("Internship")).toBeNull();
  });
  it("the shipped ticket types are well formed", () => {
    const list = loadIntents(KB);
    expect(list.length).toBeGreaterThanOrEqual(10);
    for (const it of list) expect(it.examples.length).toBeGreaterThanOrEqual(4);
    expect(new Set(list.map((i) => i.id)).size).toBe(list.length);
  });
});

describe.skipIf(!existsSync(join(MODEL, "model.safetensors")))("with the real model (potion-base-8M)", () => {
  const rag = TicketRag.load(KB, loadEmbedder(MODEL));
  it("reworded tickets: no wrong type, at most 3 unsure of 24", () => {
    let wrong = 0, unsure = 0;
    for (const [q, want] of PARAPHRASES) {
      const c = rag.classify(q);
      if (!c) unsure++;
      else if (c.intent.id !== want) wrong++;
    }
    expect(wrong).toBe(0);
    expect(unsure).toBeLessThanOrEqual(3);
  });
  it("passage search finds the policy for the question", () => {
    expect(rag.search("when is my security deposit refunded")[0]?.source).toMatch(/deposit/);
    expect(rag.search("how do I get my completion certificate")[0]?.source).toMatch(/certificate/);
  });
});
