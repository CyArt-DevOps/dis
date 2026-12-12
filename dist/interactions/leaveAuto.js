import { ActionRowBuilder, ButtonBuilder, ButtonStyle, MessageFlags, } from "discord.js";
import { prisma } from "../core/db.js";
import { logger } from "../core/logger.js";
import { isStaff } from "../lib/rbac.js";
import { decideLeave as decideLeaveRow, staffRoleIdsForLeave } from "../services/leave.js";
import { declineMessage, decideLeave as reviewLeave, fmtDay } from "../ai/leaveDecider.js";
import { parseSubjects } from "../ai/leaveDocRules.js";
import { announceLeaveDecision } from "./leave.js";
/**
 * Automatic leave review (D2, feature/hrbot-integration): every leave request is answered without HR.
 *
 *   on request    the rules decide at once (src/ai/leaveDecider.ts: PLAN leave rule + reason check)
 *   on upload     a certificate / timetable the requester posts in the leave channel is read
 *                 (OCRia-nano + fixed rules, no LLM for documents) and the request is decided again
 *   exam leave    a conversation (user 2026-12-13): official timetable on letterhead → for a common
 *                 timetable the intern names their subjects → if the exam days differ from the request,
 *                 the bot offers the exam days with Agree / Disagree buttons
 *   outcomes      approve / reject → the same effects as HR's buttons (announceLeaveDecision); declines are
 *                 worded kindly with the reason and next steps
 *                 ask_document / ask_subjects / offer_days → the bot asks; the request stays pending
 *                 exception → the bot says it was passed on and pings the HR roles once; stays pending
 *
 * Off unless LEAVE_AUTO=true. HR can still decide any pending request by hand at any time.
 * Per-request state is kept in BotSetting "leaveAuto:<id>". Live-ticket replays (scripts/replay-live-leaves.ts)
 * are marked "replayRow:<id>": their decisions are only posted in the thread (no DM, no close, no Team Lead note).
 */
const PREFIX = "leaveAuto:";
const DOC_TYPES = ["image/png", "image/jpeg", "image/jpg", "image/webp", "application/pdf"];
const MAX_DOC_BYTES = 10 * 1024 * 1024;
const MAX_STATE_TEXT = 40_000;
export const AUTO_LABEL = "CyArt HR (automatic)";
export const OFFER_IDS = { agree: "leaveOffer:agree", disagree: "leaveOffer:disagree" };
export const leaveAutoLive = (env = process.env) => env.LEAVE_AUTO === "true";
async function readState(id) {
    const row = await prisma.botSetting.findUnique({ where: { key: `${PREFIX}${id}` } });
    try {
        return row ? JSON.parse(row.value) : { attempts: 0 };
    }
    catch {
        return { attempts: 0 };
    }
}
async function writeState(id, s) {
    // the timetable text is kept for the next step; trimmed so the row stays small
    const doc = s.doc ? { ...s.doc, text: s.doc.text.slice(0, MAX_STATE_TEXT), lines: [] } : undefined;
    const value = JSON.stringify({ ...s, doc });
    await prisma.botSetting.upsert({ where: { key: `${PREFIX}${id}` }, create: { key: `${PREFIX}${id}`, value }, update: { value } });
}
async function isReplay(id) {
    return Boolean(await prisma.botSetting.findUnique({ where: { key: `replayRow:${id}` } }));
}
/** Pure. The dis row's type as the reviewer's kind (a half day is stored with halfDay set). */
export function kindOf(row) {
    if (row.halfDay)
        return "half_day";
    return (["casual", "sick", "exam", "half_day"].includes(row.type) ? row.type : "casual");
}
/** Pure. Whether a message attachment is a document the reviewer can read. */
export function documentOf(att) {
    const type = (att.contentType ?? "").split(";")[0].trim().toLowerCase();
    const byName = /\.(png|jpe?g|webp|pdf)$/i.test(att.name ?? "");
    return (DOC_TYPES.includes(type) || byName) && att.size > 0 && att.size <= MAX_DOC_BYTES;
}
/** Pure. The Agree / Disagree row for an offer of exam days. */
export function offerButtons(id) {
    return new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId(`${OFFER_IDS.agree}:${id}`).setLabel("Agree").setStyle(ButtonStyle.Success), new ButtonBuilder().setCustomId(`${OFFER_IDS.disagree}:${id}`).setLabel("Disagree").setStyle(ButtonStyle.Secondary));
}
async function channelOf(guild, id) {
    if (!id)
        return null;
    const c = guild.channels.cache.get(id) ?? (await guild.channels.fetch(id).catch(() => null));
    return c && c.isTextBased() ? c : null;
}
async function download(url, contentType, name) {
    const res = await fetch(url);
    if (!res.ok)
        throw new Error(`download ${res.status}`);
    const bytes = Buffer.from(await res.arrayBuffer());
    const mediaType = (contentType ?? (name?.toLowerCase().endsWith(".pdf") ? "application/pdf" : "image/png")).split(";")[0];
    return { mediaType, base64: bytes.toString("base64") };
}
/**
 * The readable documents already in the channel, newest first (the requester's; in a replay thread, any).
 * Interns often upload the real timetable first and a photo or note later, so every one is tried.
 */
async function documentsIn(ch, userId, replay, max = 4) {
    if (!("messages" in ch))
        return [];
    const msgs = await ch.messages.fetch({ limit: 50 }).catch(() => null);
    if (!msgs)
        return [];
    const out = [];
    for (const m of [...msgs.values()].sort((a, b) => b.createdTimestamp - a.createdTimestamp)) {
        if (!replay && m.author.id !== userId)
            continue;
        for (const att of m.attachments.values()) {
            if (out.length >= max || !documentOf(att))
                continue;
            const d = await download(att.url, att.contentType, att.name).catch(() => null);
            if (d)
                out.push(d);
        }
    }
    return out;
}
async function post(ch, userId, replay, content, components = []) {
    if (!ch || !("send" in ch))
        return;
    const head = replay ? "" : `<@${userId}> `;
    await ch.send({ content: `${head}${content}`.slice(0, 1990), components, allowedMentions: { users: replay ? [] : [userId] } }).catch(() => { });
}
/** Approve / reject through HR's path (replays: only the status, nothing sent to the intern). */
async function finish(guild, me, id, approve, days, replay) {
    const result = await decideLeaveRow(id, approve, me.id, approve ? days : undefined);
    if (result && !replay)
        await announceLeaveDecision(me, id, result, approve, approve ? days : undefined, AUTO_LABEL);
}
/**
 * Review one pending request and act on the result. Returns the decision, or null when it was not
 * reviewed (switched off, not pending, bot not in the guild). Never throws: a failure is logged and the
 * request stays with HR.
 */
export async function autoReviewLeave(guild, id, opts = {}) {
    if (!leaveAutoLive())
        return null;
    try {
        const row = await prisma.leaveRequest.findUnique({ where: { id } });
        if (!row || row.status !== "pending" || row.guildId !== guild.id)
            return null;
        const me = guild.members.me ?? (await guild.members.fetchMe().catch(() => null));
        if (!me)
            return null;
        const replay = await isReplay(id);
        const state = await readState(id);
        const ch = await channelOf(guild, row.channelId);
        const subjects = opts.subjects ?? state.subjects;
        // Candidate documents: the new upload first, then the earlier ones in the channel (newest first).
        const candidates = opts.document ? [opts.document] : [];
        if ((opts.document || (opts.lookForDocument && !state.doc)) && ch) {
            for (const d of await documentsIn(ch, row.userId, replay))
                if (!candidates.some((c) => c.base64 === d.base64))
                    candidates.push(d);
        }
        const prior = (await prisma.leaveRequest.findMany({
            where: { guildId: row.guildId, userId: row.userId, id: { not: id } },
            select: { type: true, startAt: true, status: true },
        }));
        const member = await prisma.member.findUnique({ where: { id: row.userId }, select: { fullName: true } }).catch(() => null);
        const decide = (document) => (opts.review ?? reviewLeave)({
            id, type: kindOf(row), startAt: row.startAt, endAt: row.endAt, reason: row.reason, createdAt: row.createdAt,
            internName: member?.fullName ?? undefined, document, documentAttempts: state.attempts, subjects,
            // a new upload replaces the timetable read earlier
            documentText: document ? undefined : state.doc,
        }, prior);
        // Use the first document that can be decided on; only when none can, the newest one's answer stands.
        let decision = await decide(candidates[0]);
        let document = candidates[0];
        for (const d of candidates.slice(1)) {
            if (decision.outcome !== "ask_document")
                break;
            const next = await decide(d);
            if (next.outcome !== "ask_document") {
                decision = next;
                document = d;
            }
        }
        logger.info({ leave: id, outcome: decision.outcome, trail: decision.trail }, "Leave reviewed automatically");
        const next = { attempts: state.attempts, last: decision.outcome, subjects, doc: decision.documentText ?? state.doc };
        if (decision.outcome === "approve" || decision.outcome === "reject") {
            await post(ch, row.userId, replay, decision.message);
            await finish(guild, me, id, decision.outcome === "approve", decision.approvedDays, replay);
        }
        else if (decision.outcome === "ask_document") {
            // a document was read and refused → one attempt used (the reviewer stops asking at its limit)
            if (document)
                next.attempts = state.attempts + 1;
            await post(ch, row.userId, replay, decision.message);
        }
        else if (decision.outcome === "ask_subjects") {
            if (opts.subjects)
                next.attempts = state.attempts + 1;
            await post(ch, row.userId, replay, decision.message);
        }
        else if (decision.outcome === "offer_days") {
            next.offeredDays = decision.offeredDays;
            await post(ch, row.userId, replay, decision.message, [offerButtons(id)]);
        }
        else if (state.last !== "exception") {
            const hr = staffRoleIdsForLeave(guild);
            await post(ch, row.userId, replay, `${decision.message}${hr.length && !replay ? `\n${hr.map((r) => `<@&${r}>`).join(" ")} this request needs a decision.` : ""}`);
        }
        await writeState(id, next);
        return decision;
    }
    catch (err) {
        logger.warn({ err, leave: id }, "Automatic leave review failed; left for HR");
        return null;
    }
}
/** A message in a pending leave channel: a document → read it; while subjects are asked for → the subjects. */
export async function onLeaveChannelMessage(message) {
    if (!leaveAutoLive() || !message.guild || message.author.bot)
        return;
    const row = await prisma.leaveRequest.findFirst({ where: { channelId: message.channelId, status: "pending" } });
    if (!row)
        return;
    const replay = await isReplay(row.id);
    if (!replay && row.userId !== message.author.id)
        return;
    const att = [...message.attachments.values()].find((a) => documentOf(a));
    try {
        if (att) {
            await autoReviewLeave(message.guild, row.id, { document: await download(att.url, att.contentType, att.name) });
            return;
        }
        const state = await readState(row.id);
        if (state.last === "ask_subjects" && message.content.trim()) {
            const subjects = parseSubjects(message.content);
            if (subjects.length)
                await autoReviewLeave(message.guild, row.id, { subjects });
        }
    }
    catch (err) {
        logger.warn({ err, leave: row.id }, "Could not handle the leave channel message");
    }
}
/** On start: review pending requests nobody (human or automatic) has answered yet. */
export async function reviewPendingLeaves(guild) {
    if (!leaveAutoLive())
        return 0;
    const rows = await prisma.leaveRequest.findMany({ where: { guildId: guild.id, status: "pending" }, select: { id: true }, take: 300 });
    let n = 0;
    for (const r of rows) {
        const s = await readState(r.id);
        if (s.last)
            continue;
        if (await autoReviewLeave(guild, r.id, { lookForDocument: true }))
            n++;
    }
    return n;
}
const cid = (i) => (i.isButton() ? i.customId : null);
/** Agree / Disagree on an offer of exam days: the requester (or staff) answers. */
export const leaveOfferHandler = {
    id: "leave-offer",
    ack: "self",
    matches: (i) => i.isButton() && /^leaveOffer:(agree|disagree):\d+$/.test(cid(i) ?? ""),
    async handle(i) {
        if (!i.isButton() || !i.guild)
            return;
        const [, choice, raw] = i.customId.split(":");
        const id = Number(raw);
        const row = await prisma.leaveRequest.findUnique({ where: { id } });
        const member = await i.guild.members.fetch(i.user.id).catch(() => null);
        const replay = await isReplay(id);
        if (!row || (row.userId !== i.user.id && !(member && isStaff(member)) && !replay)) {
            await i.reply({ content: "Only the person who raised this request can answer.", flags: MessageFlags.Ephemeral }).catch(() => { });
            return;
        }
        await i.deferUpdate().catch(() => { });
        if (row.status !== "pending") {
            await i.followUp({ content: "This request has already been decided.", flags: MessageFlags.Ephemeral }).catch(() => { });
            return;
        }
        const state = await readState(id);
        const days = state.offeredDays ?? [];
        const me = i.guild.members.me ?? (await i.guild.members.fetchMe().catch(() => null));
        if (!me || !days.length)
            return;
        await i.message.edit({ components: [] }).catch(() => { });
        const ch = await channelOf(i.guild, row.channelId);
        if (choice === "agree") {
            await post(ch, row.userId, replay, `Thank you for confirming. Your exam leave is approved for ${days.map(fmtDay).join(", ")}. All the best for your exams!`);
            await finish(i.guild, me, id, true, days, replay);
            await writeState(id, { ...state, last: "approve" });
        }
        else {
            await post(ch, row.userId, replay, declineMessage({
                what: "exam leave request",
                reason: "exam leave can only be given for the days you have an exam, and you chose not to take it on the exam days we offered.",
                details: [`Exam days we offered: ${days.map(fmtDay).join(", ")}`],
                next: "if your exam dates are different from the timetable, raise a new request for those dates and upload the latest official timetable.",
            }));
            await finish(i.guild, me, id, false, undefined, replay);
            await writeState(id, { ...state, last: "reject" });
        }
    },
};
//# sourceMappingURL=leaveAuto.js.map