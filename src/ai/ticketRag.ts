import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Bm25, KnowledgeBase, rrf, tokenize, type Chunk, type Hit } from "./rag.js";
import { cosine, StaticEmbedder, type Embedder } from "./embed.js";

/**
 * Mini RAG for support tickets: hybrid retrieval = BM25 (lexical, src/ai/rag.ts) + static sentence
 * embeddings (dense, src/ai/embed.ts, model2vec potion-base-8M, pure TypeScript, CPU, <1 ms a query).
 *
 *   classify(text)  which ticket type this is (kb/tickets/intents.json), with a confidence; null when the
 *                   best type is too weak or too close to a different one (→ a person reads it)
 *   search(text)    the knowledge passages (kb/**.md: policy, FAQ, rules) to answer from, fused with
 *                   reciprocal-rank fusion
 *
 * Each ticket type is scored by its best-matching example phrasing: lexical (BM25, scaled to 0..1 by the
 * query's top score) and dense (cosine) are blended, w·lex + (1−w)·dense. The embedding model is optional:
 * without it (no model files) everything runs on BM25 alone.
 * Model files (huggingface.co/minishlab/potion-base-8M, MIT): model.safetensors + tokenizer.json in
 * TICKET_EMBED_DIR (default models/potion-base-8M).
 */

export interface TicketIntent { id: string; label: string; action: string; examples: string[] }
export interface IntentScore { intent: TicketIntent; lex: number; dense: number; fused: number; example: string }
export interface TicketClass {
  intent: TicketIntent; confidence: number; margin: number; example: string; ranked: IntentScore[];
  /** Other types the same ticket also asks about (e.g. a certificate AND the deposit refund). */
  also: TicketIntent[];
}

/**
 * Blend and thresholds, grid-searched on the hand-written paraphrase set (scripts/eval-ticket-rag.ts), never on live
 * tickets, scoring right − 3·wrong: 21 right / 0 wrong / 3 unsure of 24 (BM25 alone 21 / 3 / 0, dense alone
 * 21 / 0 / 3 at its own best). Mostly dense; BM25 breaks ties on exact words (EMS, LOR, GitHub).
 */
export const TICKET_RAG = { wLex: 0.1, minFused: 0.45, minMargin: 0.02, alsoWithin: 0.08 };

export function loadIntents(kbDir: string): TicketIntent[] {
  const raw = JSON.parse(readFileSync(join(kbDir, "tickets", "intents.json"), "utf8")) as { intents: TicketIntent[] };
  return raw.intents;
}

/** The embedding model, or null when its files are missing (BM25 only). */
export function loadEmbedder(dir = process.env.TICKET_EMBED_DIR ?? join(process.cwd(), "models", "potion-base-8M")): Embedder | null {
  if (!existsSync(join(dir, "model.safetensors")) || !existsSync(join(dir, "tokenizer.json"))) return null;
  return new StaticEmbedder(dir);
}

/** Words that name no ticket topic on their own. */
const VAGUE = new Set(["internship", "intern", "query", "issue", "problem", "help", "request", "doubt", "support", "ticket", "urgent", "important", "information", "info", "update", "regarding", "related", "concern", "question", "cyart"]);
/** Pure. True when every word of the text is a vague one (or there are none). */
export function isVague(text: string): boolean {
  const words = tokenize(text);
  return words.every((w) => VAGUE.has(w));
}

export class TicketRag {
  private readonly exampleChunks: Chunk[];
  private readonly exampleIntent: TicketIntent[];
  private readonly exampleBm25: Bm25;
  private readonly exampleVecs: Float32Array[] | null;
  private readonly passageVecs: Float32Array[] | null;

  constructor(readonly intents: TicketIntent[], readonly kb: KnowledgeBase, readonly embedder: Embedder | null) {
    this.exampleChunks = [];
    this.exampleIntent = [];
    for (const it of intents) {
      it.examples.forEach((ex, i) => {
        this.exampleChunks.push({ id: `${it.id}#${i}`, source: `intent:${it.id}`, title: it.label, text: ex });
        this.exampleIntent.push(it);
      });
    }
    this.exampleBm25 = new Bm25(this.exampleChunks);
    this.exampleVecs = embedder ? this.exampleChunks.map((c) => embedder.embed(c.text)) : null;
    this.passageVecs = embedder ? kb.chunks.map((c) => embedder.embed(`${c.title}\n${c.text}`)) : null;
  }

  static load(kbDir: string, embedder: Embedder | null = loadEmbedder()): TicketRag {
    return new TicketRag(loadIntents(kbDir), KnowledgeBase.fromDir(kbDir), embedder);
  }

  get hybrid(): boolean { return this.embedder !== null; }

  /** Every ticket type, best first. */
  scores(text: string, wLex = TICKET_RAG.wLex): IntentScore[] {
    const lexHits = this.exampleBm25.search(text, this.exampleChunks.length);
    const top = lexHits[0]?.score ?? 0;
    const lexById = new Map(lexHits.map((h) => [h.id, top > 0 ? h.score / top : 0]));
    const qv = this.embedder?.embed(text);
    const best = new Map<string, IntentScore>();
    this.exampleChunks.forEach((c, i) => {
      const intent = this.exampleIntent[i]!;
      const lex = lexById.get(c.id) ?? 0;
      const dense = qv && this.exampleVecs ? Math.max(0, cosine(qv, this.exampleVecs[i]!)) : 0;
      const fused = qv ? wLex * lex + (1 - wLex) * dense : lex;
      const prev = best.get(intent.id);
      if (!prev || fused > prev.fused) best.set(intent.id, { intent, lex, dense, fused, example: c.text });
    });
    return [...best.values()].sort((a, b) => b.fused - a.fused);
  }

  /** The ticket type, or null when unsure (too weak, or too close to a different type). */
  classify(text: string, o: { wLex: number; minFused: number; minMargin: number; alsoWithin?: number } = TICKET_RAG): TicketClass | null {
    // A ticket that only says "Internship" / "query" / "issue" names no topic: a person asks what it is about.
    if (isVague(text)) return null;
    const ranked = this.scores(text, o.wLex);
    const [first, second] = ranked;
    if (!first) return null;
    const margin = first.fused - (second?.fused ?? 0);
    const minFused = this.hybrid ? o.minFused : 0.5;
    if (first.fused < minFused || margin < o.minMargin) return null;
    // a second topic: close to the first, and its own phrase actually matched (not just similar wording)
    const also = ranked.slice(1).filter((s) => s.fused >= minFused && first.fused - s.fused <= (o.alsoWithin ?? 0) && s.lex > 0).map((s) => s.intent);
    return { intent: first.intent, confidence: first.fused, margin, example: first.example, ranked, also };
  }

  /** Knowledge passages for the answer: BM25 and dense rankings fused with reciprocal-rank fusion. */
  search(text: string, k = 5): Hit[] {
    const lexical = new Bm25(this.kb.chunks).search(text, k * 2);
    if (!this.embedder || !this.passageVecs) return lexical.slice(0, k);
    const qv = this.embedder.embed(text);
    const dense = this.kb.chunks
      .map((c, i) => ({ ...c, score: cosine(qv, this.passageVecs![i]!) }))
      .sort((a, b) => b.score - a.score)
      .slice(0, k * 2);
    return rrf([lexical, dense], 60, k);
  }
}
