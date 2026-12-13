import { ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder } from "discord.js";
import { env } from "../config/env.js";
import { prisma } from "../core/db.js";
import { logger } from "../core/logger.js";
import { botClient, botGuild } from "../core/botClient.js";
import { notifyMember } from "./notify.js";
import { emsPost, integrationEnabled } from "./emsClient.js";
import { WARN_ACK_PREFIX } from "./warnings.js";
/**
 * Team reports (user rule 2026-12-13): a Team Lead, Co-Lead or Pod Representative says in a ticket that a team
 * member is not working / inactive. EMS decides (api services/teamReports.js); the bot only acts on Discord:
 *
 *   reportInactiveMember(...)     entry point for the ticket flow: one EMS report per mentioned member, and the text
 *                                 to post in the ticket. EMS checks the reporter's role over the member.
 *   deliverTeamWarning(...)       EMS → POST /api/v1/team-warns: a Warn row (source "ems", kind "team") and the
 *                                 warning DM with an Acknowledge button (private-thread fallback). The button is
 *                                 handled by warnings.ts (warningAckHandler), which tells EMS (warning.acknowledged).
 *   expireTeamWarning(uid)        EMS → POST /team-warns/:uid/expire at the deadline: closes the copy so the button
 *                                 stops working, or answers "acknowledged" if it was pressed (EMS may not know yet).
 *   ackTeamWarning(uid)           EMS → POST /team-warns/:uid/ack: acknowledged on the email page.
 *   notifyReporter(...)           EMS → POST /team-reports/notify: an outcome in the reporter's ticket (DM if gone).
 *
 * Off unless TEAM_REPORTS_AUTO=true (EMS has its own switch with the same name).
 */
export const teamReportsOn = () => String(process.env.TEAM_REPORTS_AUTO ?? "").trim().toLowerCase() === "true";
export class TeamReportError extends Error {
    code;
    constructor(code, message) {
        super(message);
        this.code = code;
    }
}
// --------------------------------------------------------------- ticket entry
/** Results EMS gives that mean "not acted on": the ticket goes to HR. */
const TO_HR = new Set(["off", "not_allowed", "unknown_member", "unknown_reporter", "undelivered", "needs_person", "no_discord", "error"]);
export const ASK_FOR_MENTIONS = "Thank you for letting us know. I could not find the members you mean in your team. Please write each member's full name, or mention them with @, in this ticket.";
/** Added under a reply that found members by name. */
export const MISSED_HINT = "If I missed anyone, please write their full name or mention them with @.";
/** Pure. Discord user mentions in a message, in order, without duplicates (<@id> and <@!id>). */
export function mentionedMemberIds(text, exclude = []) {
    const skip = new Set(exclude);
    const out = [];
    for (const m of String(text ?? "").matchAll(/<@!?(\d{15,25})>/g)) {
        const id = m[1];
        if (!skip.has(id) && !out.includes(id))
            out.push(id);
    }
    return out;
}
/** Pure. The ticket reply for EMS's per-member results. */
export function replyFor(results) {
    if (!results.length)
        return ASK_FOR_MENTIONS;
    const lines = results.map((r) => {
        if (results.length === 1)
            return r.message;
        // Most messages already start with the name ("Asha Rao has been sent …"): no "Asha Rao: Asha Rao …".
        return r.name && r.message.includes(r.name) ? `• ${r.message}` : `• ${r.name ?? `<@${r.memberId}>`}: ${r.message}`;
    });
    return [...lines, "", MISSED_HINT].join("\n");
}
/**
 * Entry point for the ticket flow (user rule 2026-12-13): a Team Lead / Pod Rep names members who are not working.
 * New members get a formal warning (Discord + email, 24 h to acknowledge); a member who already acknowledged one from an
 * earlier ticket is removed at once. Never throws: an EMS failure is returned as result "error" (toHr).
 */
export async function reportInactiveMember(input) {
    if (!teamReportsOn() || !integrationEnabled())
        return { handled: false, toHr: true, results: [], reply: "" };
    const text = String(input.text ?? "").slice(0, 4000);
    const mentionedIds = [...new Set([...(input.confirmed ? [] : mentionedMemberIds(text, [input.reporterId])), ...(input.memberIds ?? [])])]
        .filter((id) => /^\d{15,25}$/.test(id) && id !== input.reporterId)
        .slice(0, 10);
    let r;
    try {
        r = await emsPost("/team-reports/from-text", { reporterDiscordId: input.reporterId, text, mentionedIds, ticketRef: input.ticketChannelId ?? null, subject: input.subject ?? null, ...(input.confirmed ? { confirmed: true } : {}) }, 60_000);
    }
    catch (err) {
        logger.warn({ err }, "Team report: EMS call failed");
        return { handled: true, toHr: true, results: [], reply: "We could not process this right now, so HR will look at it." };
    }
    const results = (r.results ?? []).map((x) => ({
        memberId: x.memberDiscordId ?? "", result: x.result, message: x.message, name: x.name,
    }));
    if (!results.length) {
        const result = r.result ?? "none_found";
        if (result === "off")
            return { handled: false, toHr: true, results: [], reply: "" };
        return { handled: true, toHr: result !== "none_found", results: [], reply: result === "none_found" ? ASK_FOR_MENTIONS : r.message ?? ASK_FOR_MENTIONS };
    }
    return { handled: true, toHr: results.some((x) => TO_HR.has(x.result)), results, reply: replyFor(results) };
}
export const ASK_IDENTIFY = [
    "Thank you for letting us know. Before any warning is sent, I need to be sure who you mean.",
    "Please write, for each member: their **full name**, their **Discord profile ID** (or mention them with @) and their **email**.",
].join("\n");
/** Members a warning can go to: in the reporter's team, current, with Discord linked. */
export const confirmable = (r) => r.members.filter((m) => m.allowed && m.memberDiscordId);
/** Pure. The confirmation question: who will be warned, and who cannot be (with why). */
export function confirmText(r) {
    const ok = confirmable(r);
    const lines = ["Thank you. Please confirm the member(s) before I send the formal warning:"];
    for (const m of ok) {
        lines.push(`• **${m.name}** · <@${m.memberDiscordId}> (ID ${m.memberDiscordId})${m.email ? ` · ${m.email}` : ""}`
            + (m.priorAcknowledged ? "\n  ⚠️ Already acknowledged a formal warning earlier: confirming **ends their internship**." : ""));
    }
    const notTeam = r.members.filter((m) => !m.allowed);
    const noDiscord = r.members.filter((m) => m.allowed && !m.memberDiscordId);
    if (notTeam.length)
        lines.push("", `Not in a team you lead, so I cannot warn them: ${notTeam.map((m) => m.name).join(", ")}.`);
    if (noDiscord.length)
        lines.push("", `No Discord account linked in EMS, so HR will handle: ${noDiscord.map((m) => m.name).join(", ")}.`);
    if (r.unknownIds.length)
        lines.push("", `I could not find these Discord IDs in EMS: ${r.unknownIds.join(", ")}.`);
    lines.push("", "Reply **yes** if this is right. If anyone is wrong or missing, write the full list again: each member's full name, Discord profile ID and email.");
    return lines.join("\n");
}
/** Who the ticket means, for the reporter to confirm (EMS writes nothing). null = switched off or EMS did not answer. */
export async function resolveInactiveMembers(input) {
    if (!teamReportsOn() || !integrationEnabled())
        return null;
    const text = String(input.text ?? "").slice(0, 4000);
    const mentionedIds = mentionedMemberIds(text, [input.reporterId]).slice(0, 10);
    try {
        const r = await emsPost("/team-reports/resolve", { reporterDiscordId: input.reporterId, text, mentionedIds }, 30_000);
        if (r.result === "off" || r.result === "unknown_reporter")
            return null;
        if (r.result === "not_lead")
            return { members: [], unknownIds: [], notLead: true };
        return { members: r.members ?? [], unknownIds: r.unknownIds ?? [] };
    }
    catch (err) {
        logger.warn({ err }, "Team report: EMS resolve failed");
        return null;
    }
}
const OPEN_STATUSES = ["sent", "dm-failed"];
function warningMessage(warnId, title, body, due) {
    const embed = new EmbedBuilder()
        .setColor(0xf97316)
        .setTitle(title.slice(0, 250))
        .setDescription(body.replaceAll("{deadline}", `<t:${Math.floor(due.getTime() / 1000)}:f>`).slice(0, 4000))
        .setFooter({ text: `Warning #${warnId}` })
        .setTimestamp(new Date());
    const row = new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId(`${WARN_ACK_PREFIX}${warnId}`).setLabel("Acknowledge").setStyle(ButtonStyle.Primary));
    return { embed, row };
}
/**
 * Deliver an EMS team-report warning. Idempotent on uid: a warning already delivered (or acknowledged) is never sent
 * again; one that failed before is tried again.
 */
export async function deliverTeamWarning(input, now = new Date()) {
    const guild = botGuild(env.DISCORD_GUILD_ID);
    if (!guild || !botClient())
        throw new TeamReportError("bot_offline", "The bot is offline; try again later.");
    let w = await prisma.warn.findUnique({ where: { externalUid: input.uid } });
    if (w && (w.status === "sent" || w.status === "acknowledged")) {
        return { delivered: true, via: "dm", warnId: w.id, deliveredAt: w.sentAt?.toISOString() ?? null, ackDueAt: w.ackDueAt?.toISOString() ?? null };
    }
    if (w && !["proposed", "dm-failed"].includes(w.status)) {
        return { delivered: false, via: "none", warnId: w.id, deliveredAt: null, ackDueAt: null, reason: `closed (${w.status})` };
    }
    if (!w) {
        try {
            w = await prisma.warn.create({
                data: {
                    guildId: env.DISCORD_GUILD_ID,
                    userId: input.discordUserId,
                    modId: "ems",
                    source: "ems",
                    kind: "team",
                    status: "proposed",
                    issuedBy: "Team report (EMS)",
                    reason: input.reason.slice(0, 1500),
                    externalUid: input.uid,
                },
            });
        }
        catch (err) {
            if (err?.code !== "P2002")
                throw err;
            w = await prisma.warn.findUnique({ where: { externalUid: input.uid } });
            if (!w)
                throw err;
            return deliverTeamWarning(input, now);
        }
    }
    const due = new Date(now.getTime() + input.ackHours * 3600_000);
    const { embed, row } = warningMessage(w.id, input.title, input.body, due);
    const delivery = await notifyMember(guild, input.discordUserId, { embeds: [embed], components: [row], threadName: `Warning #${w.id}` });
    if (delivery.via === "none") {
        await prisma.warn.update({ where: { id: w.id }, data: { status: "dm-failed" } });
        logger.warn({ warn: w.id }, "Team-report warning could not be delivered");
        return { delivered: false, via: "none", warnId: w.id, deliveredAt: null, ackDueAt: null, reason: "not_deliverable" };
    }
    await prisma.warn.update({
        where: { id: w.id },
        data: { status: "sent", sentAt: now, ackDueAt: due, dmChannelId: delivery.channelId, dmMessageId: delivery.messageId },
    });
    logger.info({ warn: w.id, via: delivery.via }, "Team-report warning delivered");
    return { delivered: true, via: delivery.via, warnId: w.id, deliveredAt: now.toISOString(), ackDueAt: due.toISOString() };
}
/** The 12-hour reminder: DM or private thread, with the Acknowledge button again. Only while the warning is open. */
export async function remindTeamWarning(uid, content) {
    const guild = botGuild(env.DISCORD_GUILD_ID);
    if (!guild || !botClient())
        throw new TeamReportError("bot_offline", "The bot is offline; try again later.");
    const w = await prisma.warn.findUnique({ where: { externalUid: uid } });
    if (!w)
        throw new TeamReportError("not_found", "No warning with this uid.");
    if (w.status !== "sent")
        return { via: "none" };
    const embed = new EmbedBuilder().setColor(0xf97316).setTitle("Reminder: formal warning").setDescription(content.slice(0, 4000)).setFooter({ text: `Warning #${w.id}` });
    const row = new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId(`${WARN_ACK_PREFIX}${w.id}`).setLabel("Acknowledge").setStyle(ButtonStyle.Primary));
    const d = await notifyMember(guild, w.userId, { embeds: [embed], components: [row], threadName: `Warning #${w.id} reminder` });
    if (d.via === "none")
        throw new TeamReportError("not_deliverable", "The reminder could not be delivered.");
    return { via: d.via };
}
/** Swap the Acknowledge button on the delivered message for a disabled label (best effort). */
async function closeButton(w, label, ok) {
    const client = botClient();
    if (!client || !w.dmChannelId || !w.dmMessageId)
        return;
    try {
        const ch = await client.channels.fetch(w.dmChannelId);
        if (!ch || !ch.isTextBased())
            return;
        const msg = await ch.messages.fetch(w.dmMessageId);
        const row = new ActionRowBuilder().addComponents(new ButtonBuilder()
            .setCustomId(`${WARN_ACK_PREFIX}${w.id}:done`)
            .setLabel(label)
            .setStyle(ok ? ButtonStyle.Success : ButtonStyle.Secondary)
            .setDisabled(true));
        await msg.edit({ components: [row] });
    }
    catch (err) {
        logger.debug({ err, warn: w.id }, "Could not update the warning button");
    }
}
/** The deadline passed in EMS: close the copy (→ "expired"), or report the acknowledgement EMS has not heard of. */
export async function expireTeamWarning(uid) {
    const w = await prisma.warn.findUnique({ where: { externalUid: uid } });
    if (!w)
        throw new TeamReportError("not_found", "No warning with this uid.");
    if (w.status === "acknowledged")
        return { status: "acknowledged", acknowledgedAt: w.acknowledgedAt?.toISOString() ?? null };
    if (w.status === "ack-missed")
        return { status: "expired" };
    if (!OPEN_STATUSES.includes(w.status))
        return { status: w.status };
    const r = await prisma.warn.updateMany({ where: { id: w.id, status: { in: OPEN_STATUSES } }, data: { status: "ack-missed" } });
    if (r.count === 0)
        return expireTeamWarning(uid); // the button won the race: read again
    await closeButton(w, "Not acknowledged in time", false);
    return { status: "expired" };
}
/** Acknowledged on EMS's email page: the copy follows. */
export async function ackTeamWarning(uid, at = new Date()) {
    const w = await prisma.warn.findUnique({ where: { externalUid: uid } });
    if (!w)
        throw new TeamReportError("not_found", "No warning with this uid.");
    const r = await prisma.warn.updateMany({ where: { id: w.id, status: { in: OPEN_STATUSES } }, data: { status: "acknowledged", acknowledgedAt: at } });
    if (r.count)
        await closeButton(w, "Acknowledged", true);
    const now = await prisma.warn.findUnique({ where: { id: w.id }, select: { status: true } });
    return { status: now?.status ?? w.status };
}
/** Post an outcome in the reporter's ticket channel; DM the reporter when the channel is gone. */
export async function notifyReporter(input, guild = botGuild(env.DISCORD_GUILD_ID)) {
    const client = botClient();
    if (!guild || !client)
        throw new TeamReportError("bot_offline", "The bot is offline; try again later.");
    const content = `<@${input.reporterDiscordId}> ${input.content}`.slice(0, 2000);
    if (input.channelId) {
        const ch = await guild.channels.fetch(input.channelId).catch(() => null);
        if (ch && ch.isTextBased()) {
            try {
                await ch.send({ content, allowedMentions: { users: [input.reporterDiscordId] } });
                return { via: "ticket" };
            }
            catch (err) {
                logger.warn({ err, channel: input.channelId }, "Team report: could not post in the ticket");
            }
        }
    }
    try {
        const user = await client.users.fetch(input.reporterDiscordId);
        await user.send({ content: input.content.slice(0, 2000), allowedMentions: { parse: [] } });
        return { via: "dm" };
    }
    catch {
        throw new TeamReportError("not_deliverable", "Neither the ticket nor the reporter's DMs could be reached.");
    }
}
//# sourceMappingURL=teamReports.js.map