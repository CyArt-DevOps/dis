/**
 * Offline replay of the AI HR officer against real history. READ-ONLY:
 * reads ticket transcripts from a local folder and LeaveRequest rows with
 * findMany; never writes to the database or Discord.
 *
 *   npx tsx scripts/ai-replay.ts --tx <dir of ticket-N.txt> --since 2026-11-09 --out report.md
 *
 * Uses whatever AI_PROVIDER is configured (none → rules only).
 * The report has no usernames or Discord ids, but ticket subjects and leave
 * reasons can name people and carry health details: keep it local, never publish.
 */
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PrismaClient } from "@prisma/client";
import { getLlm } from "../src/ai/llm.js";
import { KnowledgeBase } from "../src/ai/rag.js";
import { handleTicket, type TicketDecision, type TicketInput } from "../src/ai/ticketAgent.js";
import { decideLeave, istDate, type LeaveDecision, type LeaveKind, type LeavePolicy, type PriorLeave } from "../src/ai/leaveDecider.js";

const arg = (k: string, d?: string) => {
  const i = process.argv.indexOf(`--${k}`);
  return i > 0 ? process.argv[i + 1]! : d;
};
const TX = arg("tx");
const SINCE = new Date(`${arg("since", "2026-11-09")}T00:00:00+05:30`);
const OUT = arg("out", "ai-replay.md")!;

// Announced 2026-11-03: no casual leave and certificate for every sick leave, 16–30 Nov.
const POLICY: LeavePolicy = {
  casualBlackouts: [{ from: "2026-11-16", to: "2026-11-30" }],
  sickCertificateAlways: [{ from: "2026-11-16", to: "2026-11-30" }],
  maxDocumentAttempts: 2,
};

// ---------------------------------------------------------------------------
// Transcripts

interface Parsed {
  id: number;
  type: string;
  subject: string;
  input: TicketInput;
  firstStaffReplyH: number | null;
}

const LINE = /^\[(\d{4}-\d{2}-\d{2}T[\d:.]+Z)\] ([^:]+): ([\s\S]*)$/;

export function parseTranscript(txt: string): Parsed | null {
  const [head, opener, closer] = txt.split("\n", 3);
  const m = /^Ticket #(\d+) · ([\w-]+) · (.*)$/.exec(head ?? "");
  if (!m) return null;
  const openerId = /Opened by (\d+)/.exec(opener ?? "")?.[1] ?? "";
  const closerName = /Closed by (.+)/.exec(closer ?? "")?.[1]?.trim();
  // Messages may span lines: split on timestamp headers.
  const msgs: { at: Date; author: string; text: string }[] = [];
  for (const block of txt.split(/\n(?=\[\d{4}-\d{2}-\d{2}T)/).slice(1)) {
    const lm = LINE.exec(block.trim());
    if (lm) msgs.push({ at: new Date(lm[1]!), author: lm[2]!, text: lm[3]!.trim() });
  }
  const isBot = (a: string) => /#\d{4}$/.test(a);
  const openedAt = msgs[0]?.at;
  // Staff: the closer, and anyone who @-mentions the opener.
  const staff = new Set<string>(closerName ? [closerName] : []);
  for (const x of msgs) if (!isBot(x.author) && x.text.includes(`<@${openerId}>`)) staff.add(x.author);
  const intern = msgs.find((x) => !isBot(x.author) && !staff.has(x.author))?.author;
  const firstStaff = msgs.find((x) => staff.has(x.author));
  // What the AI would see before staff answered: intern messages up to the first staff reply.
  const cutoff = firstStaff?.at ?? new Date(8.64e15);
  const texts = msgs.filter((x) => x.author === intern && x.at < cutoff && x.text !== "[no content]").map((x) => x.text);
  return {
    id: Number(m[1]),
    type: m[2]!,
    subject: m[3]!.trim(),
    input: { subject: m[3]!.trim(), messages: texts },
    firstStaffReplyH: firstStaff && openedAt ? (firstStaff.at.getTime() - openedAt.getTime()) / 3.6e6 : null,
  };
}

const AUTO = new Set(["answer", "redirect", "questionnaire"]);

function pct(n: number, d: number): string {
  return d ? `${Math.round((100 * n) / d)}%` : "–";
}

function cell(s: string, max = 70): string {
  const t = s.replace(/\s+/g, " ").replace(/\|/g, "/").replace(/<@&?\d+>/g, "@…");
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

async function replayTickets(kb: KnowledgeBase, out: string[]) {
  if (!TX) {
    out.push("## Tickets\n\nSkipped (no --tx folder).\n");
    return;
  }
  const parsed = readdirSync(TX)
    .filter((f) => /^ticket-\d+\.txt$/.test(f))
    .map((f) => parseTranscript(readFileSync(join(TX, f), "utf8")))
    .filter((p): p is Parsed => !!p && (p.type === "hr-help" || p.type === "general"))
    .sort((a, b) => a.id - b.id);
  const rows: { p: Parsed; d: TicketDecision }[] = [];
  for (const p of parsed) rows.push({ p, d: await handleTicket(p.input, { kb }) });

  const byCat = new Map<string, { n: number; auto: number; actions: Map<string, number> }>();
  for (const { d } of rows) {
    const c = byCat.get(d.category) ?? { n: 0, auto: 0, actions: new Map() };
    c.n++;
    if (AUTO.has(d.action)) c.auto++;
    const key = `${d.action}${d.escalateTo ? `→${d.escalateTo}` : ""}`;
    c.actions.set(key, (c.actions.get(key) ?? 0) + 1);
    byCat.set(d.category, c);
  }
  const auto = rows.filter((r) => AUTO.has(r.d.action)).length;
  const waits = rows.map((r) => r.p.firstStaffReplyH).filter((h): h is number => h !== null).sort((a, b) => a - b);
  const median = waits.length ? waits[Math.floor(waits.length / 2)]! : NaN;

  out.push(`## Tickets (${rows.length} HR Help / General transcripts)\n`);
  out.push(`- First reply handled by the bot with no person (answer, self-service redirect or questionnaire): **${auto} (${pct(auto, rows.length)})**`);
  out.push(`- Passed to a person: ${rows.length - auto} (${pct(rows.length - auto, rows.length)})`);
  out.push(`- HR's actual median time to first reply on these tickets: ${median.toFixed(1)} h (the bot replies in seconds)\n`);
  out.push("| Category | Tickets | Bot handles first reply | Actions |\n|---|---|---|---|");
  for (const [cat, c] of [...byCat].sort((a, b) => b[1].n - a[1].n))
    out.push(`| ${cat} | ${c.n} | ${pct(c.auto, c.n)} | ${[...c.actions].map(([k, v]) => `${k} ${v}`).join(", ")} |`);
  out.push("\n<details><summary>Per ticket</summary>\n\n| # | Subject | Category | Action | Via |\n|---|---|---|---|---|");
  for (const { p, d } of rows) out.push(`| ${p.id} | ${cell(p.subject)} | ${d.category} | ${d.action}${d.escalateTo ? `→${d.escalateTo}` : ""} | ${d.via} |`);
  out.push("\n</details>\n");
}

// ---------------------------------------------------------------------------
// Leaves

async function replayLeaves(out: string[]) {
  const prisma = new PrismaClient();
  try {
    const all = await prisma.leaveRequest.findMany({
      where: { createdAt: { gte: new Date(SINCE.getTime() - 40 * 86_400_000) } },
      select: { id: true, userId: true, type: true, startAt: true, endAt: true, reason: true, status: true, createdAt: true, halfDay: true },
      orderBy: { createdAt: "asc" },
    });
    const target = all.filter((l) => l.createdAt >= SINCE && ["casual", "sick", "exam", "half_day"].includes(l.halfDay ? "half_day" : l.type));
    const rows: { l: (typeof all)[number]; d: LeaveDecision }[] = [];
    for (const l of target) {
      // History = this intern's earlier requests with HR's real outcomes.
      const prior: PriorLeave[] = all.filter((p) => p.userId === l.userId && p.createdAt < l.createdAt).map((p) => ({ type: p.type, startAt: p.startAt, status: p.status }));
      const type = (l.halfDay ? "half_day" : l.type) as LeaveKind;
      const d = await decideLeave({ id: l.id, type, startAt: l.startAt, endAt: l.endAt, reason: l.reason, createdAt: l.createdAt }, prior, { policy: POLICY });
      rows.push({ l, d });
    }
    const outcomes = ["approve", "reject", "ask_document", "exception"] as const;
    const statuses = ["approved", "rejected", "pending"];
    const matrix = new Map<string, number>();
    for (const { l, d } of rows) matrix.set(`${d.outcome}|${l.status}`, (matrix.get(`${d.outcome}|${l.status}`) ?? 0) + 1);
    const decidedByHr = rows.filter((r) => r.l.status !== "pending");
    const agree = decidedByHr.filter((r) => (r.d.outcome === "approve" && r.l.status === "approved") || (r.d.outcome === "reject" && r.l.status === "rejected")).length;
    const final = rows.filter((r) => r.d.outcome === "approve" || r.d.outcome === "reject").length;

    out.push(`## Leaves (${rows.length} requests since ${istDate(SINCE)})\n`);
    out.push(`- Bot reaches a final decision (approve / reject) with no person: **${final} (${pct(final, rows.length)})**`);
    out.push(`- Asks for a document: ${rows.filter((r) => r.d.outcome === "ask_document").length} · Exception contact: ${rows.filter((r) => r.d.outcome === "exception").length}`);
    out.push(`- Agreement with HR where HR decided and the bot gave a final decision: ${agree} / ${decidedByHr.filter((r) => r.d.outcome === "approve" || r.d.outcome === "reject").length}`);
    out.push(`- Reason check ran on ${rows.filter((r) => r.d.reasonChecked).length} (needs an AI provider)\n`);
    out.push(`| Bot ↓ / HR → | ${statuses.join(" | ")} |\n|---|${statuses.map(() => "---").join("|")}|`);
    for (const o of outcomes) out.push(`| ${o} | ${statuses.map((s) => matrix.get(`${o}|${s}`) ?? 0).join(" | ")} |`);
    out.push("\n**Where the bot and HR disagree** (rule that fired):\n");
    const reasons = new Map<string, number>();
    for (const { l, d } of rows) {
      if (l.status === "pending") continue;
      const disagree = (d.outcome === "approve" && l.status === "rejected") || (d.outcome === "reject" && l.status === "approved");
      if (!disagree) continue;
      const key = `bot ${d.outcome} / HR ${l.status}: ${d.trail[d.trail.length - 1]}`;
      reasons.set(key, (reasons.get(key) ?? 0) + 1);
    }
    for (const [k, v] of [...reasons].sort((a, b) => b[1] - a[1])) out.push(`- ${k}: ${v}`);
    out.push("\n<details><summary>Per request</summary>\n\n| # | Type | Dates (IST) | Reason | HR | Bot | Rule |\n|---|---|---|---|---|---|---|");
    for (const { l, d } of rows)
      out.push(`| ${l.id} | ${l.halfDay ? "half_day" : l.type} | ${istDate(l.startAt)}→${istDate(l.endAt)} | ${cell(l.reason, 50)} | ${l.status} | ${d.outcome} | ${cell(d.trail[d.trail.length - 1] ?? "", 50)} |`);
    out.push("\n</details>\n");
  } finally {
    await prisma.$disconnect();
  }
}

async function main() {
  const llm = await getLlm();
  const kb = KnowledgeBase.fromDir("kb");
  const out = [
    `# AI HR officer: offline replay`,
    ``,
    `Generated ${new Date().toISOString()} · provider: **${llm.name}** · knowledge base: ${kb.chunks.length} chunks. Read-only: nothing was sent to interns, Discord or the database.`,
    ``,
  ];
  out.push(
    "**Read these numbers as coverage, not accuracy.**",
    "",
    "- **Ticket text is partial.** Transcripts drop the opener's description, so the bot sees mostly the subject line. \"Handled\" means a fixed reply fired; whether it was the right reply was spot-checked by hand, not scored.",
    "- **No leave documents were available.** Certificates and timetables were never stored, so every exam leave and every multi-day sick leave ends in `ask_document` here.",
    `- **No reason or document check ran here** unless an AI provider was configured (this run: ${llm.name}). Agreement with HR therefore covers only the rule-decidable subset.`,
    ""
  );
  await replayTickets(kb, out);
  await replayLeaves(out);
  writeFileSync(OUT, out.join("\n"));
  console.log(`wrote ${OUT}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
