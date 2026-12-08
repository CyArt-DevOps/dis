import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";

/**
 * Retrieval for the AI HR officer: the knowledge base is a folder of Markdown
 * files (`kb/`): policy written for the bot plus snapshots of the server's
 * #rules / #faq / #intern-guide channels (scripts/kb-sync-discord.ts).
 *
 * Retrieval is BM25 over heading-aware chunks, always available and free.
 * When EMBED_BASE_URL + EMBED_MODEL are set (any OpenAI-compatible /embeddings,
 * e.g. local Ollama `nomic-embed-text`), dense similarity is added and the two
 * rankings are merged with reciprocal-rank fusion.
 *
 * Every answer must cite chunk ids returned here; no citation means no answer.
 */

export interface Chunk {
  id: string; // "<file>#<n>"
  source: string; // relative file path
  title: string; // nearest heading
  text: string;
}

export interface Hit extends Chunk {
  score: number;
}

const STOP = new Set(
  "a an the and or of to in on for is are was were be been i my me you your we our it this that with as at by from can will do does did not no yes have has had please kindly sir mam ma'am hello hi regarding about".split(" ")
);

/** Pure. Lower-cased word tokens without stopwords; keeps numbers and ₹ amounts. */
export function tokenize(text: string): string[] {
  return (text.toLowerCase().match(/[a-z0-9₹]+/g) ?? []).filter((t) => t.length > 1 && !STOP.has(t)).map(stem);
}

/** Pure. Very light stemming so "certificates"/"certificate", "leaves"/"leave" meet. */
export function stem(t: string): string {
  if (t.length > 4 && t.endsWith("ies")) return t.slice(0, -3) + "y";
  if (t.length > 4 && t.endsWith("es") && !t.endsWith("ses")) return t.slice(0, -1);
  if (t.length > 3 && t.endsWith("s") && !t.endsWith("ss")) return t.slice(0, -1);
  return t;
}

/** Pure. Split Markdown into chunks at headings, then at ~900 chars on paragraph breaks. */
export function chunkMarkdown(source: string, md: string, maxChars = 900): Chunk[] {
  const out: Chunk[] = [];
  let title = source;
  let buf: string[] = [];
  const flush = () => {
    const text = buf.join("\n").trim();
    buf = [];
    if (!text) return;
    for (const piece of splitLong(text, maxChars)) out.push({ id: `${source}#${out.length + 1}`, source, title, text: piece });
  };
  for (const line of md.replace(/^---[\s\S]*?---\n/, "").split(/\r?\n/)) {
    const h = /^#{1,4}\s+(.*)$/.exec(line);
    if (h) {
      flush();
      title = h[1]!.trim();
    }
    buf.push(line);
  }
  flush();
  return out;
}

function splitLong(text: string, max: number): string[] {
  if (text.length <= max) return [text];
  const parts: string[] = [];
  let cur = "";
  for (const para of text.split(/\n\s*\n/)) {
    if (cur && cur.length + para.length > max) {
      parts.push(cur.trim());
      cur = "";
    }
    cur += para + "\n\n";
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts;
}

export class Bm25 {
  private readonly docs: { chunk: Chunk; tf: Map<string, number>; len: number }[] = [];
  private readonly df = new Map<string, number>();
  private avgLen = 0;

  constructor(chunks: Chunk[], private readonly k1 = 1.4, private readonly b = 0.75) {
    for (const c of chunks) {
      const toks = tokenize(`${c.title} ${c.text}`);
      const tf = new Map<string, number>();
      for (const t of toks) tf.set(t, (tf.get(t) ?? 0) + 1);
      for (const t of tf.keys()) this.df.set(t, (this.df.get(t) ?? 0) + 1);
      this.docs.push({ chunk: c, tf, len: toks.length });
    }
    this.avgLen = this.docs.reduce((n, d) => n + d.len, 0) / Math.max(1, this.docs.length);
  }

  search(query: string, k = 5): Hit[] {
    const q = [...new Set(tokenize(query))];
    const N = this.docs.length;
    const scored = this.docs.map((d) => {
      let s = 0;
      for (const t of q) {
        const f = d.tf.get(t);
        if (!f) continue;
        const idf = Math.log(1 + (N - (this.df.get(t) ?? 0) + 0.5) / ((this.df.get(t) ?? 0) + 0.5));
        s += idf * ((f * (this.k1 + 1)) / (f + this.k1 * (1 - this.b + (this.b * d.len) / this.avgLen)));
      }
      return { ...d.chunk, score: s };
    });
    return scored.filter((h) => h.score > 0).sort((a, b) => b.score - a.score).slice(0, k);
  }
}

/** Pure. Reciprocal-rank fusion of several rankings (by chunk id). */
export function rrf(rankings: Hit[][], k = 60, limit = 5): Hit[] {
  const score = new Map<string, number>();
  const byId = new Map<string, Hit>();
  for (const list of rankings) {
    list.forEach((h, i) => {
      score.set(h.id, (score.get(h.id) ?? 0) + 1 / (k + i + 1));
      if (!byId.has(h.id)) byId.set(h.id, h);
    });
  }
  return [...score.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([id, s]) => ({ ...byId.get(id)!, score: s }));
}

function cosine(a: number[], b: number[]): number {
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i]! * b[i]!;
    na += a[i]! * a[i]!;
    nb += b[i]! * b[i]!;
  }
  return dot / (Math.sqrt(na * nb) || 1);
}

async function embed(texts: string[]): Promise<number[][] | null> {
  const base = process.env.EMBED_BASE_URL;
  const model = process.env.EMBED_MODEL;
  if (!base || !model) return null;
  const res = await fetch(base.replace(/\/$/, "") + "/embeddings", {
    method: "POST",
    headers: { "content-type": "application/json", ...(process.env.EMBED_API_KEY ? { authorization: `Bearer ${process.env.EMBED_API_KEY}` } : {}) },
    body: JSON.stringify({ model, input: texts }),
  });
  if (!res.ok) return null;
  const json = (await res.json()) as { data?: { embedding: number[] }[] };
  return json.data?.map((d) => d.embedding) ?? null;
}

export class KnowledgeBase {
  private readonly bm25: Bm25;
  private vectors: number[][] | null = null;

  constructor(readonly chunks: Chunk[]) {
    this.bm25 = new Bm25(chunks);
  }

  static fromDir(dir: string): KnowledgeBase {
    const files: string[] = [];
    const walk = (d: string) => {
      for (const name of readdirSync(d)) {
        const p = join(d, name);
        if (statSync(p).isDirectory()) walk(p);
        else if (name.endsWith(".md")) files.push(p);
      }
    };
    walk(dir);
    const chunks = files.sort().flatMap((f) => chunkMarkdown(relative(dir, f).replace(/\\/g, "/"), readFileSync(f, "utf8")));
    return new KnowledgeBase(chunks);
  }

  /** BM25, fused with embeddings when configured. */
  async search(query: string, k = 5): Promise<Hit[]> {
    const lexical = this.bm25.search(query, k * 2);
    if (process.env.EMBED_BASE_URL && process.env.EMBED_MODEL) {
      try {
        if (!this.vectors) this.vectors = await embed(this.chunks.map((c) => `${c.title}\n${c.text}`));
        const qv = this.vectors ? (await embed([query]))?.[0] : null;
        if (this.vectors && qv) {
          const dense = this.chunks
            .map((c, i) => ({ ...c, score: cosine(qv, this.vectors![i]!) }))
            .sort((a, b) => b.score - a.score)
            .slice(0, k * 2);
          return rrf([lexical, dense], 60, k);
        }
      } catch {
        /* embeddings are optional: fall back to BM25 */
      }
    }
    return lexical.slice(0, k);
  }

  byId(id: string): Chunk | undefined {
    return this.chunks.find((c) => c.id === id);
  }
}
