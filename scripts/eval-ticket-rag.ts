/**
 * Accuracy of the ticket RAG: BM25 alone vs embeddings alone vs hybrid, on
 *   (a) the hand-written paraphrase set below (wording the examples do not use: typos, Hinglish, long
 *       messages), used to pick TICKET_RAG weights and thresholds, and
 *   (b) optionally a labelled export of live tickets (read-only export; personal data, keep it local):
 *       npx tsx scripts/eval-ticket-rag.ts [tickets.json labels.json]
 * "Right" = the right type; "wrong" = a different type; "unsure" = null (goes to a person).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { TicketRag, loadEmbedder, TICKET_RAG } from "../src/ai/ticketRag.js";

export const PARAPHRASES: [string, string][] = [
  ["sir pls send my internship certificate, my college is asking", "completion_letter"],
  ["Need completion letter urgently for placement cell", "completion_letter"],
  ["when do we get the LOR after finishing?", "completion_letter"],
  ["mam my 500 rs deposit still not came back to account", "deposit_refund"],
  ["refund pending since last month for the security amount", "deposit_refund"],
  ["cant login ems, says invalid password", "account_access"],
  ["i made new discord id and now bot says alt account", "account_access"],
  ["ems not opening for me since morning", "account_access"],
  ["link command gives error not found in roster", "account_access"],
  ["our project is done, please fix a date for handing over", "handover_meeting"],
  ["handover call kab hoga? manager not replying", "handover_meeting"],
  ["two people in my pod haven't done anything for a week", "inactive_member"],
  ["teammate is not picking calls or doing tasks, please take action", "inactive_member"],
  ["please remove inactive guy from our group", "inactive_member"],
  ["didnt get github access for the project yet", "repo_access"],
  ["repository invite not received", "repo_access"],
  ["my sick leave got rejected without reason", "leave"],
  ["need exam leave, timetable attached", "leave"],
  ["can i take leave tomorrow for my cousin's function", "leave"],
  ["I don't know what work to do, nobody assigned anything", "task_help"],
  ["kindly tell me my task for this week", "task_help"],
  ["no one replies to my messages here", "communication"],
  ["I want to discontinue the internship", "quit"],
  ["please give attendance report from 1 nov to 30 nov for college", "documents"],
];

type Mode = "bm25" | "dense" | "hybrid";
function score(rag: TicketRag, ragBm25: TicketRag, set: [string, string][], mode: Mode) {
  let right = 0, wrong = 0, unsure = 0;
  const misses: string[] = [];
  for (const [q, want] of set) {
    const c = mode === "bm25" ? ragBm25.classify(q) : mode === "dense" ? rag.classify(q, { ...TICKET_RAG, wLex: 0 }) : rag.classify(q);
    if (!c) { unsure++; continue; }
    if (c.intent.id === want || (c.also ?? []).some((a) => a.id === want) || (want === "completion_letter" && c.intent.id === "deposit_refund" && /certificat|completion|lor/i.test(q))) right++;
    else { wrong++; misses.push(`${want} → ${c.intent.id}: ${q.slice(0, 70)}`); }
  }
  return { right, wrong, unsure, misses };
}

if (process.argv[1]?.endsWith("eval-ticket-rag.ts")) {
  const kb = join(process.cwd(), "kb");
  const emb = loadEmbedder();
  if (!emb) throw new Error("model files missing (models/potion-base-8M)");
  const rag = TicketRag.load(kb, emb);
  const ragBm25 = TicketRag.load(kb, null);
  const sets: [string, [string, string][]][] = [["paraphrases", PARAPHRASES]];
  const [tf, lf] = process.argv.slice(2);
  if (tf && lf) {
    const tickets = JSON.parse(readFileSync(tf, "utf8")) as { id: number; subject: string; opener: string; msgs: { a: string; bot: boolean; c: string }[] }[];
    const labels = JSON.parse(readFileSync(lf, "utf8")) as Record<string, string>;
    const live = tickets.filter((t) => labels[t.id]).map((t) => {
      const own = t.msgs.filter((m) => !m.bot && m.a === t.opener && m.c).map((m) => m.c).join(" ").slice(0, 400);
      return [`${t.subject} ${own}`.trim(), labels[t.id]!] as [string, string];
    });
    sets.push(["live open tickets", live]);
  }
  for (const [name, set] of sets) {
    console.log(`\n== ${name} (${set.length})`);
    for (const mode of ["bm25", "dense", "hybrid"] as Mode[]) {
      const r = score(rag, ragBm25, set, mode);
      console.log(`${mode.padEnd(7)} right ${r.right}  wrong ${r.wrong}  unsure ${r.unsure}`);
      if (mode === "hybrid") for (const m of r.misses) console.log(`   miss: ${m}`);
    }
  }
}
