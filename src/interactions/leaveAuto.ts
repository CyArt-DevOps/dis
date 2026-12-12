import type { Guild, GuildMember, Message, TextChannel } from "discord.js";
import { prisma } from "../core/db.js";
import { logger } from "../core/logger.js";
import { decideLeave as decideLeaveRow, staffRoleIdsForLeave } from "../services/leave.js";
import { decideLeave as reviewLeave, type LeaveDecision, type LeaveKind, type PriorLeave } from "../ai/leaveDecider.js";
import type { LlmImage } from "../ai/llm.js";
import { announceLeaveDecision } from "./leave.js";

/**
 * Automatic leave review (D2, feature/hrbot-integration): every leave request is answered without HR.
 *
 *   on request    the rules decide at once (src/ai/leaveDecider.ts: PLAN leave rule + reason check)
 *   on upload     a certificate / timetable posted by the requester in the leave channel is read
 *                 (OCRia-nano + fixed rules, no LLM for documents) and the request is decided again
 *   outcomes      approve / reject → the same effects as HR's buttons (announceLeaveDecision)
 *                 ask_document     → the bot asks in the channel; the request stays pending
 *                 exception        → the bot says it was passed on and pings the HR roles; stays pending
 *
 * Off unless LEAVE_AUTO=true. HR can still decide any pending request by hand at any time.
 * Per-request state (document attempts, last outcome) is kept in BotSetting "leaveAuto:<id>".
 */

const PREFIX = "leaveAuto:";
const DOC_TYPES = ["image/png", "image/jpeg", "image/jpg", "image/webp", "application/pdf"];
const MAX_DOC_BYTES = 10 * 1024 * 1024;
export const AUTO_LABEL = "CyArt HR (automatic)";

export const leaveAutoLive = (env: Record<string, string | undefined> = process.env) => env.LEAVE_AUTO === "true";

interface AutoState { attempts: number; last?: string }

async function readState(id: number): Promise<AutoState> {
  const row = await prisma.botSetting.findUnique({ where: { key: `${PREFIX}${id}` } });
  try { return row ? (JSON.parse(row.value) as AutoState) : { attempts: 0 }; } catch { return { attempts: 0 }; }
}
async function writeState(id: number, s: AutoState) {
  const value = JSON.stringify(s);
  await prisma.botSetting.upsert({ where: { key: `${PREFIX}${id}` }, create: { key: `${PREFIX}${id}`, value }, update: { value } });
}

/** Pure. The dis row's type as the reviewer's kind (a half day is stored with halfDay set). */
export function kindOf(row: { type: string; halfDay?: boolean | number | null }): LeaveKind {
  if (row.halfDay) return "half_day";
  return (["casual", "sick", "exam", "half_day"].includes(row.type) ? row.type : "casual") as LeaveKind;
}

/** Pure. Whether a message attachment is a document the reviewer can read. */
export function documentOf(att: { contentType?: string | null; size: number; name?: string | null }): boolean {
  const type = (att.contentType ?? "").split(";")[0]!.trim().toLowerCase();
  const byName = /\.(png|jpe?g|webp|pdf)$/i.test(att.name ?? "");
  return (DOC_TYPES.includes(type) || byName) && att.size > 0 && att.size <= MAX_DOC_BYTES;
}

/**
 * Review one pending request and act on the result. Returns the decision, or null when it was not
 * reviewed (switched off, not pending, bot not in the guild). Never throws: a failure is logged and the
 * request stays with HR.
 */
export async function autoReviewLeave(
  guild: Guild,
  id: number,
  opts: { document?: LlmImage; review?: typeof reviewLeave } = {}
): Promise<LeaveDecision | null> {
  if (!leaveAutoLive()) return null;
  try {
    const row = await prisma.leaveRequest.findUnique({ where: { id } });
    if (!row || row.status !== "pending" || row.guildId !== guild.id) return null;
    const me = guild.members.me ?? (await guild.members.fetchMe().catch(() => null));
    if (!me) return null;
    const state = await readState(id);
    const prior: PriorLeave[] = (await prisma.leaveRequest.findMany({
      where: { guildId: row.guildId, userId: row.userId, id: { not: id } },
      select: { type: true, startAt: true, status: true },
    })) as PriorLeave[];
    const member = await prisma.member.findUnique({ where: { id: row.userId }, select: { fullName: true } }).catch(() => null);
    const decision = await (opts.review ?? reviewLeave)(
      {
        id, type: kindOf(row), startAt: row.startAt, endAt: row.endAt, reason: row.reason, createdAt: row.createdAt,
        internName: member?.fullName ?? undefined, document: opts.document, documentAttempts: state.attempts,
      },
      prior
    );
    logger.info({ leave: id, outcome: decision.outcome, trail: decision.trail }, "Leave reviewed automatically");
    const channel = row.channelId ? (guild.channels.cache.get(row.channelId) as TextChannel | undefined) : undefined;

    if (decision.outcome === "approve" || decision.outcome === "reject") {
      const approve = decision.outcome === "approve";
      await channel?.send({ content: `<@${row.userId}> ${decision.message}`, allowedMentions: { users: [row.userId] } }).catch(() => {});
      const result = await decideLeaveRow(id, approve, me.id, approve ? decision.approvedDays : undefined);
      if (result) await announceLeaveDecision(me as GuildMember, id, result, approve, approve ? decision.approvedDays : undefined, AUTO_LABEL);
      await writeState(id, { attempts: state.attempts, last: decision.outcome });
      return decision;
    }
    if (decision.outcome === "ask_document") {
      // A document was read and refused → one attempt used (the reviewer stops asking at its limit).
      const attempts = opts.document ? state.attempts + 1 : state.attempts;
      await channel?.send({ content: `<@${row.userId}> ${decision.message}`, allowedMentions: { users: [row.userId] } }).catch(() => {});
      await writeState(id, { attempts, last: decision.outcome });
      return decision;
    }
    // exception: a person decides
    if (state.last !== "exception") {
      const hr = staffRoleIdsForLeave(guild);
      await channel?.send({
        content: `<@${row.userId}> ${decision.message}${hr.length ? `\n${hr.map((r) => `<@&${r}>`).join(" ")} this request needs a decision.` : ""}`,
        allowedMentions: { users: [row.userId], roles: hr },
      }).catch(() => {});
    }
    await writeState(id, { attempts: state.attempts, last: "exception" });
    return decision;
  } catch (err) {
    logger.warn({ err, leave: id }, "Automatic leave review failed; left for HR");
    return null;
  }
}

/** A requester's upload in their pending leave channel: read it and decide again. */
export async function onLeaveChannelMessage(message: Message): Promise<void> {
  if (!leaveAutoLive() || !message.guild || message.author.bot) return;
  const att = [...message.attachments.values()].find((a) => documentOf(a));
  if (!att) return;
  const row = await prisma.leaveRequest.findFirst({ where: { channelId: message.channelId, status: "pending" } });
  if (!row || row.userId !== message.author.id) return;
  try {
    const res = await fetch(att.url);
    if (!res.ok) throw new Error(`download ${res.status}`);
    const bytes = Buffer.from(await res.arrayBuffer());
    const mediaType = (att.contentType ?? (att.name?.toLowerCase().endsWith(".pdf") ? "application/pdf" : "image/png")).split(";")[0]!;
    await autoReviewLeave(message.guild, row.id, { document: { mediaType, base64: bytes.toString("base64") } });
  } catch (err) {
    logger.warn({ err, leave: row.id }, "Could not read the uploaded leave document");
  }
}

/** On start: review pending requests nobody (human or automatic) has answered yet. */
export async function reviewPendingLeaves(guild: Guild): Promise<number> {
  if (!leaveAutoLive()) return 0;
  const rows = await prisma.leaveRequest.findMany({ where: { guildId: guild.id, status: "pending" }, select: { id: true }, take: 200 });
  let n = 0;
  for (const r of rows) {
    const s = await readState(r.id);
    if (s.last) continue;
    if (await autoReviewLeave(guild, r.id)) n++;
  }
  return n;
}
