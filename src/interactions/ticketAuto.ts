import { join } from "node:path";
import {
  ActionRowBuilder, ButtonBuilder, ButtonStyle, ChannelType, MessageFlags, PermissionFlagsBits,
  type Guild, type GuildMember, type Message, type TextBasedChannel, type TextChannel,
} from "discord.js";
import type { InteractionHandler } from "../core/registry.js";
import { prisma } from "../core/db.js";
import { logger } from "../core/logger.js";
import { org } from "../config/loader.js";
import { isStaff } from "../lib/rbac.js";
import { deriveMembership } from "../lib/membership.js";
import { assignRoles } from "../services/onboarding.js";
import { leaveApprovalsChannel } from "../services/leave.js";
import { memberEmail } from "../services/memberEmail.js";
import { dmPaused } from "../services/notify.js";
import { requestLetterhead } from "../services/letterhead.js";
import { requestCompletion } from "../services/completion.js";
import { ASK_IDENTIFY, confirmText, confirmable, reportInactiveMember, resolveInactiveMembers, teamReportsOn } from "../services/teamReports.js";
import {
  LETTERHEAD_PAGE_DEFAULT, MSG, classifyTicket, hasDetails, decideAlt, missingAltDetails, namesADay, parseAltDetails, yesNo,
  type AltOutcome, type AltRecords, type Classified, type TicketKind,
} from "../ai/ticketRules.js";
import { TicketRag } from "../ai/ticketRag.js";
import { handleTicket } from "../ai/ticketAgent.js";
import { KnowledgeBase } from "../ai/rag.js";
import { emsPost } from "../services/emsClient.js";

/**
 * Automatic answers for four kinds of support tickets (user's rules, 2026-12-13; rules in src/ai/ticketRules.ts):
 *
 *   completion   handover done (Tenure Completed form) → passed to the Manager; otherwise the intern is told the
 *                letter comes after the handover and how to make a letterhead letter in EMS meanwhile; a later
 *                "yes, handed over" → passed to the Manager. With TICKET_LETTERHEAD=true the bot makes the EMS
 *                "Letter Head" itself (EMS fills it from its records, logs it in Documents → Logs) and attaches
 *                the PDF in the ticket; what EMS does not hold (He/She/They, domain) is asked once, then once
 *                more; EMS cannot make it → HR with the reason. With TICKET_COMPLETION=true EMS is asked first for
 *                the Completion Certificate (hrbot D6): released (marked present in the Final Handover Meeting of
 *                a Complete project) → the PDF is posted; project Complete but not marked present → told they are
 *                not eligible, passed to the Manager and HR; no Complete project → the path above, unchanged.
 *                "Yes, handed over" asks EMS again before passing to the Manager. Replays skip the EMS check.
 *   refund       passed to the Manager and HR: roles pinged in the ticket, one line in #leave-approvals
 *   alt_account  asks Name, Project, Module and Pod, Email → our records (roles, member profile, Tenure Completed
 *                form, EMS email for this Discord id) → project matches: the account is updated through the normal
 *                assignment (roles, profile, EMS event); otherwise HR
 *   handover     asks the preferred day → "I'll share this with the Manager…" and the Manager is told in
 *                #manager-office (plus a DM to each Manager, best effort)
 *
 * Off unless TICKET_AUTO=true. The bot steps aside once the ticket is claimed or a staff member writes in it.
 * Per-ticket state lives in BotSetting "ticketAuto:<id>". Replays of live tickets (scripts/replay-live-tickets.ts)
 * are marked "ticketReplay:<id>": nobody is pinged or messaged, staff notes are shown inside the replay thread,
 * and accounts outside the test server are never changed. Never throws: failures are logged, the ticket stays
 * with staff.
 */

const PREFIX = "ticketAuto:";
const REPLAY = "ticketReplay:";
const MAX_TEXT = 4000;
export const ticketAutoLive = (env: Record<string, string | undefined> = process.env) => env.TICKET_AUTO === "true";
export const letterheadLive = (env: Record<string, string | undefined> = process.env) => env.TICKET_LETTERHEAD === "true";
/** Flowchart 2026-12-13: tickets no flow answers are tried with the knowledge base (RAG); not answerable → the Manager. */
export const ragLive = (env: Record<string, string | undefined> = process.env) => env.TICKET_RAG === "true";
export const completionLive = (env: Record<string, string | undefined> = process.env) => env.TICKET_COMPLETION === "true";
export const letterheadPage = (env: Record<string, string | undefined> = process.env) => env.EMS_LETTERHEAD_PAGE?.trim() || LETTERHEAD_PAGE_DEFAULT;

type Step = "asked_details" | "inactive_ask" | "inactive_confirm" | "asked" | "asked_again" | "letter_details" | "letter_again" | "cert_details" | "cert_again" | "answered" | "done" | "hr" | "stopped" | "none";
export interface TicketAutoState {
  kind: TicketKind | null;
  step: Step;
  alsoRefund?: boolean;
  /** alt_account: everything the intern has replied so far (details may come over several messages) */
  text?: string;
  /** outcome note for the audit trail */
  note?: string;
  /** completion: the Letter Head PDF was posted in the ticket */
  letterSent?: boolean;
  /** completion: the Completion Certificate PDF was posted in the ticket */
  certSent?: boolean;
  /** inactive: the members shown to the reporter to confirm (Discord ids) */
  memberIds?: string[];
  /** inactive: how many times the reporter was asked who they mean */
  rounds?: number;
  /** inactive: members with no Discord link (HR handles them after the confirmation) */
  hrNames?: string[];
}

export async function readTicketState(id: number): Promise<TicketAutoState | null> {
  const row = await prisma.botSetting.findUnique({ where: { key: `${PREFIX}${id}` } });
  if (!row) return null;
  try { return JSON.parse(row.value) as TicketAutoState; } catch { return null; }
}
async function writeState(id: number, s: TicketAutoState) {
  const value = JSON.stringify({ ...s, text: s.text?.slice(-MAX_TEXT) });
  await prisma.botSetting.upsert({ where: { key: `${PREFIX}${id}` }, create: { key: `${PREFIX}${id}`, value }, update: { value } });
}
async function isReplay(id: number): Promise<boolean> {
  return Boolean(await prisma.botSetting.findUnique({ where: { key: `${REPLAY}${id}` } }));
}

/** The shared ticket classifier, loaded once (kb/ + models/potion-base-8M if present). null = could not load. */
let rag: TicketRag | null | undefined;
export function ticketClassifier(): TicketRag | null {
  if (rag !== undefined) return rag;
  try {
    rag = TicketRag.load(process.env.TICKET_KB_DIR ?? join(process.cwd(), "kb"));
    logger.info({ hybrid: rag.hybrid }, "Ticket classifier loaded");
  } catch (err) {
    logger.warn({ err }, "Ticket classifier could not load; tickets stay with staff");
    rag = null;
  }
  return rag;
}
/** Tests swap the classifier. */
export function setTicketClassifier(r: TicketRag | null | undefined) { rag = r; }

interface Ctx {
  guild: Guild;
  ticket: { id: number; openerId: string; channelId: string | null; subject: string };
  ch: TextBasedChannel | null;
  replay: boolean;
  /** Approval gate (user 2026-12-21): the opener is not on a new project, so every reply waits for Manager / HR. */
  gated?: boolean;
  /** The opener's project as the bot knows it (for the draft's header). */
  project?: string | null;
}

async function channelOf(guild: Guild, id: string | null): Promise<TextBasedChannel | null> {
  if (!id) return null;
  const c = guild.channels.cache.get(id) ?? (await guild.channels.fetch(id).catch(() => null));
  return c && c.isTextBased() ? (c as TextBasedChannel) : null;
}

function roleIds(guild: Guild, names: string[]): string[] {
  return names.map((n) => guild.roles.cache.find((r) => r.name === n)?.id).filter((x): x is string => !!x);
}

type File = { attachment: Buffer; name: string };

/** A reply to the intern in the ticket; `pingRoles` are mentioned under it (not in replays); `files` attached. */
async function say(c: Ctx, content: string, pingRoles: string[] = [], files: File[] = []): Promise<boolean> {
  if (c.gated) return queueDraft(c, content, pingRoles, files);
  if (!c.ch || !("send" in c.ch)) return false;
  const roles = c.replay ? [] : roleIds(c.guild, pingRoles);
  const head = c.replay ? "" : `<@${c.ticket.openerId}> `;
  const tail = roles.length ? `\n${roles.map((r) => `<@&${r}>`).join(" ")} this ticket needs you.` : c.replay && pingRoles.length ? `\n*(would ping: ${pingRoles.join(", ")})*` : "";
  return c.ch
    .send({ content: `${head}${content}${tail}`.slice(0, 1990), allowedMentions: { users: c.replay ? [] : [c.ticket.openerId], roles }, ...(files.length ? { files } : {}) })
    .then(() => true)
    .catch((err) => { logger.warn({ err, ticket: c.ticket.id }, "Could not post the automatic ticket reply"); return false; });
}

/** One line for staff in a staff channel; in a replay the line is shown in the thread instead. */
async function staffNote(c: Ctx, channel: TextChannel | undefined, label: string, line: string) {
  const text = `🎫 **Ticket #${c.ticket.id}** (${c.ticket.subject.slice(0, 80)}) · <@${c.ticket.openerId}>${c.ch ? ` · <#${c.ch.id}>` : ""}\n${line}`;
  if (c.replay) {
    if (c.ch && "send" in c.ch) await c.ch.send({ content: `📋 *Staff note for #${label} (test replay):*\n${text}`.slice(0, 1990), allowedMentions: { parse: [] } }).catch(() => {});
    return;
  }
  if (!channel) {
    logger.warn({ ticket: c.ticket.id, channel: label }, "Staff channel missing; ticket note not posted");
    return;
  }
  await channel.send({ content: text.slice(0, 1990), allowedMentions: { parse: [] } }).catch((err) => logger.warn({ err, ticket: c.ticket.id }, "Could not post the staff note"));
}

/**
 * A ticket only lets in its type's staff roles (HR Help: HR; Technical: Manager...). A role the bot passes the
 * ticket to is let in first, so the ping reaches people who can open it. Not in replays.
 */
async function letIn(c: Ctx, roles: string[]) {
  if (c.replay || !c.ch || !("permissionOverwrites" in c.ch)) return;
  const ch = c.ch as TextChannel;
  for (const id of roleIds(c.guild, roles)) {
    if (ch.permissionsFor(id)?.has(PermissionFlagsBits.ViewChannel)) continue;
    await ch.permissionOverwrites
      .edit(id, { ViewChannel: true, SendMessages: true, ReadMessageHistory: true }, { reason: `Ticket #${c.ticket.id} passed on automatically` })
      .catch((err) => logger.warn({ err, ticket: c.ticket.id, role: id }, "Could not let the role into the ticket"));
  }
}

/** Pass the ticket on: the roles are let in and pinged in the ticket, and one line goes to #leave-approvals. */
async function passOn(c: Ctx, reply: string, roles: string[], line: string, files: File[] = []): Promise<boolean> {
  await letIn(c, roles);
  const posted = await say(c, reply, roles, files);
  await staffNote(c, leaveApprovalsChannel(c.guild), "leave-approvals", `${line} (${roles.join(" + ")})`);
  return posted;
}

function managerOffice(guild: Guild): TextChannel | undefined {
  const name = org.categories.managerOffice.textChannels[0] ?? "manager-office";
  return guild.channels.cache.find((ch) => ch.type === ChannelType.GuildText && ch.name === name) as TextChannel | undefined;
}

/** Handover day chosen: #manager-office gets the request (Manager role pinged), each Manager a DM (best effort). */
async function notifyManager(c: Ctx, preferred: string) {
  const gm = await c.guild.members.fetch(c.ticket.openerId).catch(() => null);
  const project = gm ? deriveMembership(gm).project?.name : undefined;
  const row = project ? null : await prisma.member.findUnique({ where: { id: c.ticket.openerId }, select: { project: true } }).catch(() => null);
  const proj = project ?? row?.project ?? "project not on record";
  const line = `Project handover meeting request (${proj}). Preferred day: **${preferred.replace(/\s+/g, " ").slice(0, 200)}**. Please send the intern a confirmation in the ticket.`;
  if (c.replay) return staffNote(c, undefined, "manager-office", line);
  await letIn(c, ["Manager"]);
  const office = managerOffice(c.guild);
  const mgr = roleIds(c.guild, ["Manager"]);
  const text = `🎫 **Ticket #${c.ticket.id}** · <@${c.ticket.openerId}>${c.ch ? ` · <#${c.ch.id}>` : ""}\n${line}`;
  if (office) await office.send({ content: `${mgr.map((r) => `<@&${r}>`).join(" ")} ${text}`.slice(0, 1990), allowedMentions: { roles: mgr } }).catch(() => {});
  else logger.warn({ ticket: c.ticket.id }, "manager-office channel missing; handover request only DMed");
  const role = c.guild.roles.cache.find((r) => r.name === "Manager");
  for (const m of role?.members.values() ?? []) {
    if (dmPaused() || m.user.bot) break;
    await m.send({ content: text.slice(0, 1990), allowedMentions: { parse: [] } }).catch(() => {});
  }
}

const projectsRef = () => org.projects.map((p) => ({ key: p.key, name: p.name, modules: p.modules, podsPerModule: p.podsPerModule }));

/** What we hold about the opener (roles, profile, Tenure Completed form, EMS email; same-name other account). */
export async function altRecords(guild: Guild, openerId: string, name: string | undefined, gm: GuildMember | null): Promise<AltRecords> {
  const row = await prisma.member.findUnique({ where: { id: openerId } }).catch(() => null);
  const m = gm ? deriveMembership(gm) : {};
  let account: AltRecords["account"];
  if (m.project) {
    const sameRow = row?.project === m.project.name;
    account = { project: m.project.name, module: m.moduleNum ?? (sameRow ? row?.module : null), pod: m.podNum ?? (sameRow ? row?.pod : null), batch: m.batch ?? row?.batch };
  } else if (row?.project) account = { project: row.project, module: row.module, pod: row.pod, batch: row.batch };
  const tenure = await prisma.tenureCompletion.findUnique({ where: { userId: openerId } }).catch(() => null);
  let main: AltRecords["main"];
  if (name && name.trim().length >= 3) {
    const same = await prisma.member.findMany({ where: { guildId: guild.id, id: { not: openerId }, fullName: name.trim() }, take: 2 }).catch(() => []);
    // two people with this name: not safe to pick one
    if (same.length === 1) main = { id: same[0]!.id, project: same[0]!.project, module: same[0]!.module, pod: same[0]!.pod, batch: same[0]!.batch };
  }
  const noTenure = async () => null;
  const ems = await memberEmail(openerId, noTenure);
  const mainEms = main ? await memberEmail(main.id, noTenure) : null;
  return {
    account,
    main,
    tenure: tenure ? { project: tenure.project, moduleNum: tenure.moduleNum, podNum: tenure.podNum, email: tenure.email } : undefined,
    emsEmail: ems.email,
    mainEmsEmail: mainEms?.email ?? null,
    emsUnavailable: Boolean(ems.emsUnavailable || mainEms?.emsUnavailable),
    batches: org.batches,
  };
}

const where = (o: Extract<AltOutcome, { action: "update" }>) =>
  [o.project, o.module ? `Module ${o.module}` : "", o.pod ? `Pod ${o.pod}` : ""].filter(Boolean).join(", ");

async function handleAlt(c: Ctx, state: TicketAutoState, text: string): Promise<TicketAutoState> {
  if (state.step === "answered") {
    // after the fix: "still not working" → HR
    if (/\b(not|still|again|same|error|fail\w*|doesn'?t|didn'?t|can'?t|unable)\b/i.test(text)) {
      await passOn(c, MSG.stillStuck, ["HR"], "EMS access still not working after the automatic check");
      return { ...state, step: "hr", note: "still stuck → HR" };
    }
    return state;
  }
  const all = `${state.text ?? ""}\n${text}`.trim();
  const d = parseAltDetails(all, projectsRef());
  const miss = missingAltDetails(d);
  if (miss.length) {
    if (state.step === "asked") {
      await say(c, MSG.altMissing(miss));
      return { ...state, step: "asked_again", text: all };
    }
    await passOn(c, MSG.altHr, ["HR"], `Account check: details incomplete (missing ${miss.join(", ")})`);
    return { ...state, step: "hr", text: all, note: "details incomplete" };
  }
  const gm = await c.guild.members.fetch(c.ticket.openerId).catch(() => null);
  const outcome = decideAlt(d, await altRecords(c.guild, c.ticket.openerId, d.name, gm));
  logger.info({ ticket: c.ticket.id, outcome }, "Account ticket checked automatically");
  if (outcome.action === "already_correct") {
    await say(c, MSG.altCorrect(outcome.project));
    return { ...state, step: "answered", text: all, note: "already correct" };
  }
  if (outcome.action === "hr" || !gm) {
    const reason = outcome.action === "hr" ? outcome.reason : "the account is not in the server";
    await passOn(c, MSG.altHr, ["HR"], `Account check needs HR: ${reason}`);
    return { ...state, step: "hr", text: all, note: reason };
  }
  // Project matches: the normal assignment (roles, saved profile, EMS "member.assigned" event).
  if (c.gated) {
    // Approval gate: the account changes only when Manager / HR approve the reply that announces it.
    await queueDraft(c, MSG.altUpdated(where(outcome)), [], [], { args: { batch: outcome.batch, projectKey: outcome.key, moduleNum: outcome.module, podNum: outcome.pod }, where: where(outcome), from: outcome.from });
    return { ...state, step: "answered", text: all, note: `update to ${where(outcome)} waits for approval` };
  }
  const res = await assignRoles(gm, { batch: outcome.batch, projectKey: outcome.key, moduleNum: outcome.module, podNum: outcome.pod });
  if (res.missing.length) logger.warn({ ticket: c.ticket.id, missing: res.missing }, "Some roles for the account update do not exist");
  await say(c, MSG.altUpdated(where(outcome)));
  await staffNote(c, leaveApprovalsChannel(c.guild), "leave-approvals", `Account updated automatically: ${where(outcome)} (matched the ${outcome.from} record)`);
  return { ...state, step: "answered", text: all, note: `updated from ${outcome.from}` };
}

const REFUND_LINE = "Deposit refund question (in a completion letter ticket)";
/**
 * "Yes, handed over" in answer to the Letter Head question (a bare "done" may be about the domain). Any "no / not /
 * yet / still" means it is not: "No, I haven't handed over yet. She, VAPT" is the details.
 */
export const saysHandedOver = (t: string) =>
  !/\b(no|not|nope|haven'?t|hasn'?t|didn'?t|yet|still|ongoing|in progress)\b/i.test(t) &&
  /^\s*(yes|yeah|yep|yup|ya)\b|handed (it |my project )?over|handover (is )?(done|completed)/i.test(t);

/**
 * TICKET_LETTERHEAD: ask EMS for the intern's Letter Head and post it in the ticket. `reply` is everything the
 * intern has answered to the bot's Letter Head question so far. A refund asked in the same ticket is passed to
 * the Manager and HR with the first answer only. In a replay nothing is made: a note says what would happen.
 */
async function letterhead(c: Ctx, state: TicketAutoState, reply: string): Promise<TicketAutoState> {
  const first = state.step === "none";
  const refundRoles = first && state.alsoRefund ? ["Manager", "HR"] : [];
  const post = (msg: string, files: File[] = []) =>
    refundRoles.length ? passOn(c, msg, refundRoles, REFUND_LINE, files) : say(c, msg, [], files);
  if (c.replay) {
    await post(`${MSG.letterheadSent(Boolean(state.alsoRefund))}\n*(test replay: the Letter Head would be made in EMS and attached here)*`);
    return { ...state, step: "asked", letterSent: true, note: "replay: letter head not made" };
  }
  const r = await requestLetterhead({ discordId: c.ticket.openerId, ticketRef: String(c.ticket.id), reply });
  if (r.result === "ok") {
    const posted = await post(MSG.letterheadSent(Boolean(state.alsoRefund)), [{ attachment: r.pdf, name: r.filename }]);
    if (posted) {
      logger.info({ ticket: c.ticket.id, weeks: r.values?.Weeks }, "Letter Head posted in the ticket");
      return { ...state, step: "asked", text: undefined, letterSent: true, note: "letter head posted" };
    }
    // made and logged in EMS but the post failed (file too big, no permission): a person sends it
    await passOn(c, MSG.letterheadHr, ["HR"], "Letter Head was made in EMS (Documents → Logs) but could not be posted in the ticket; please send it");
    return { ...state, step: "hr", note: "letter head made, post failed" };
  }
  if (r.result === "needs" && state.step !== "letter_again") {
    const again = state.step === "letter_details";
    await (again ? say(c, MSG.letterheadAskAgain(r.missing, r.domains)) : post(MSG.letterheadAsk(r.missing, r.domains, Boolean(state.alsoRefund))));
    return { ...state, step: again ? "letter_again" : "letter_details", text: reply || undefined, note: `letter head needs ${r.missing.join(", ")}` };
  }
  const reason = r.result === "needs" ? `details still missing (${r.missing.join(", ")})` : r.message;
  await passOn(c, MSG.letterheadHr, first && state.alsoRefund ? ["HR", "Manager"] : ["HR"], `Letter Head could not be made automatically: ${reason}${first && state.alsoRefund ? "; also asks about the deposit refund" : ""}`);
  return { ...state, step: "hr", note: `letter head: ${reason}` };
}

/**
 * TICKET_COMPLETION: ask EMS for the intern's Completion Certificate (hrbot D6). Returns the next state, or null when
 * EMS says there is no Complete project (or cannot tell): the caller then goes on as before. `first` = the ticket's
 * first answer (a refund asked in it is passed on with this one); `reply` = all the intern's answers to the
 * certificate question so far. Never called in a replay.
 */
async function certificate(c: Ctx, state: TicketAutoState, reply: string, first: boolean): Promise<TicketAutoState | null> {
  const r = await requestCompletion({ discordId: c.ticket.openerId, ticketRef: String(c.ticket.id), reply });
  const refund = first && Boolean(state.alsoRefund);
  const post = (msg: string, files: File[] = []) => (refund ? passOn(c, msg, ["Manager", "HR"], REFUND_LINE, files) : say(c, msg, [], files));
  if (r.result === "ok") {
    const posted = await post(MSG.certificateSent(refund), [{ attachment: r.pdf, name: r.filename }]);
    if (posted) {
      logger.info({ ticket: c.ticket.id, reissued: r.reissued }, "Completion Certificate posted in the ticket");
      return { ...state, step: "done", text: undefined, certSent: true, note: r.reissued ? "completion certificate posted again" : "completion certificate posted" };
    }
    await passOn(c, MSG.certificateHr, ["HR"], "Completion Certificate was made in EMS (Documents → Logs) but could not be posted in the ticket; please send it");
    return { ...state, step: "hr", note: "completion certificate made, post failed" };
  }
  if (r.result === "needs" && state.step !== "cert_again") {
    const again = state.step === "cert_details";
    await (again ? say(c, MSG.letterheadAskAgain(r.missing, r.domains)) : post(MSG.certificateAsk(r.missing, r.domains, refund)));
    return { ...state, step: again ? "cert_again" : "cert_details", text: reply || undefined, note: `completion certificate needs ${r.missing.join(", ")}` };
  }
  if (r.result === "pending_mark") {
    await passOn(c, MSG.certificatePendingMark, ["Manager"], `Completion letter request: present at the handover (${r.projects.join(", ") || "?"}), project submission not marked yet; please mark it in EMS (Handover tab)`);
    return { ...state, step: "done", note: "present, submission not marked → Manager" };
  }
  if (r.result === "extension") {
    await post(MSG.certificateExtension(r.until));
    return { ...state, step: "done", note: `submission incomplete, extension until ${r.until ?? "?"}` };
  }
  if (r.result === "not_eligible" && r.refused) {
    await passOn(c, MSG.certificateRefused, ["Manager"], `Completion letter request: certificate refused after the extension (${r.projects.join(", ") || "?"})`);
    return { ...state, step: "done", note: "certificate refused after the extension → Manager informed" };
  }
  if (r.result === "not_eligible") {
    await passOn(c, MSG.certificateNotEligible(r.projects), ["Manager", "HR"], `Completion letter request: project complete (${r.projects.join(", ") || "?"}) but the intern is not marked present in the Final Handover Meeting${refund ? "; also asks about the deposit refund" : ""}`);
    return { ...state, step: "hr", note: "not marked present in the handover → Manager + HR" };
  }
  if (["not_complete", "not_found", "not_intern", "off", "unavailable"].includes(r.result)) {
    if (r.result !== "not_complete") logger.info({ ticket: c.ticket.id, result: r.result }, "No Completion Certificate from EMS; going on as before");
    return null;
  }
  const reason = r.result === "needs" ? `details still missing (${r.missing.join(", ")})` : r.message;
  await passOn(c, MSG.certificateHr, refund ? ["HR", "Manager"] : ["HR"], `Completion Certificate is released but could not be made automatically: ${reason}${refund ? "; also asks about the deposit refund" : ""}`);
  return { ...state, step: "hr", note: `completion certificate: ${reason}` };
}

/** "Yes, handed over": the certificate if EMS has released it, else the Manager confirms the handover (as before). */
async function handedOver(c: Ctx, state: TicketAutoState): Promise<TicketAutoState> {
  if (completionLive() && !c.replay) {
    const r = await certificate(c, { ...state, step: "none" }, "", false);
    if (r) return r;
  }
  await passOn(c, MSG.completionYes, ["Manager"], "Completion letter request; the intern says the handover is done, please confirm");
  return { ...state, step: "done", note: "says handed over → Manager" };
}

async function load(guild: Guild, id: number): Promise<Ctx | null> {
  const t = await prisma.ticket.findUnique({ where: { id } });
  if (!t || t.guildId !== guild.id || t.status !== "open") return null;
  const replay = await isReplay(id);
  const gate = replay ? { gated: false, project: null } : await approvalGate(guild, t.openerId);
  return { guild, ticket: { id: t.id, openerId: t.openerId, channelId: t.channelId, subject: t.subject }, ch: await channelOf(guild, t.channelId), replay, ...gate };
}

/**
 * Team Lead / Pod Rep says members are not working (flowchart 2026-12-13): the bot first shows who it understood
 * (full name, Discord id, masked email) or asks for them; only after the reporter's "yes" does EMS warn exactly those.
 * Asked three times without a member to confirm, or EMS not answering → HR.
 */
const INACTIVE_MAX_ROUNDS = 3;
/** Pure. A plain "yes" to the member list: the first word, with nothing new after it (no mention, id or email). */
const YES_WORD = "(yes|yeah|yep|yup|ya|ok|okay|confirm|confirmed|correct|right|go ahead|please|that'?s right|all correct)";
const BARE_YES = new RegExp(`^\\s*${YES_WORD}([\\s,.!]+${YES_WORD})*[\\s.!]*$`, "i");
/** Pure. A bare "yes" to the member list ("yes", "Yes, correct."). "Yes, except Ravi" is not a yes: the bot asks again. */
export const confirmsList = (text: string): boolean => BARE_YES.test(text);
async function inactiveResolve(c: Ctx, state: TicketAutoState, text: string): Promise<TicketAutoState> {
  const rounds = (state.rounds ?? 0) + 1;
  // The reason the member reads is the first message; each later reply is a new list of who is meant.
  const all = (state.text ?? text).slice(-MAX_TEXT);
  if (c.replay) {
    await say(c, `*(replay: would look up the members in EMS and ask the reporter to confirm them)*`);
    return { ...state, kind: "inactive", step: "done", note: "inactive member report (replay)" };
  }
  const r = await resolveInactiveMembers({ reporterId: c.ticket.openerId, text });
  if (r?.notLead) {
    // Not a Team Lead / Pod Rep: the ticket stays with staff, as before the automation.
    return { ...state, kind: null, step: "none", note: "inactive member report from someone who leads no team" };
  }
  if (!r) {
    await passOn(c, "We could not process this right now, so HR will look at it.", ["HR"], "Inactive-member report: EMS did not answer or the reporter is not in EMS");
    return { ...state, kind: "inactive", step: "hr", note: "inactive: EMS resolve failed" };
  }
  const ok = confirmable(r);
  if (!ok.length) {
    if (rounds >= INACTIVE_MAX_ROUNDS) {
      await passOn(c, "Thank you. I could not match these members in EMS, so HR will look at it.", ["HR"], "Inactive-member report: members could not be identified");
      return { ...state, kind: "inactive", step: "hr", text: all, rounds, note: "inactive: members not identified" };
    }
    await say(c, r.members.length || r.unknownIds.length ? `${confirmText(r).split("\n\nReply")[0]}\n\n${ASK_IDENTIFY}` : ASK_IDENTIFY);
    return { ...state, kind: "inactive", step: "inactive_ask", text: all, rounds, note: "inactive: asked who" };
  }
  await say(c, confirmText(r));
  const hrNames = r.members.filter((m) => m.allowed && !m.memberDiscordId).map((m) => m.name);
  return { ...state, kind: "inactive", step: "inactive_confirm", text: all, rounds, memberIds: ok.map((m) => m.memberDiscordId!), hrNames, note: "inactive: asked to confirm" };
}

/** "yes": EMS warns exactly the confirmed members; the reply (and any HR hand-off) goes in the ticket. */
async function inactiveConfirmed(c: Ctx, state: TicketAutoState): Promise<TicketAutoState> {
  const out = await reportInactiveMember({
    reporterId: c.ticket.openerId, text: state.text ?? "", memberIds: state.memberIds ?? [], confirmed: true,
    subject: c.ticket.subject, ticketChannelId: c.ticket.channelId,
  });
  if (!out.handled) {
    await passOn(c, "Thank you. HR will look at this.", ["HR"], "Inactive-member report: team reports are switched off");
    return { ...state, step: "hr", note: "inactive: switched off at confirmation" };
  }
  if (out.toHr || state.hrNames?.length) {
    const extra = state.hrNames?.length ? `\n\nHR will handle: ${state.hrNames.join(", ")} (no Discord account linked in EMS).` : "";
    await passOn(c, `${out.reply}${extra}`, ["HR"], `Inactive-member report: some members need HR${state.hrNames?.length ? ` (no Discord: ${state.hrNames.join(", ")})` : ""}`);
    return { ...state, step: "hr", note: "inactive: confirmed, part needs HR" };
  }
  await say(c, out.reply);
  return { ...state, step: "done", note: "inactive: confirmed, warned" };
}

let kbCache: KnowledgeBase | null | undefined;
function knowledgeBase(): KnowledgeBase | null {
  if (kbCache !== undefined) return kbCache;
  try { kbCache = KnowledgeBase.fromDir(process.env.TICKET_KB_DIR ?? join(process.cwd(), "kb")); } catch (err) {
    logger.warn({ err }, "Ticket knowledge base could not load; unanswered tickets stay with staff");
    kbCache = null;
  }
  return kbCache;
}
/** Tests swap the knowledge base. */
export function setTicketKnowledgeBase(kb: KnowledgeBase | null | undefined) { kbCache = kb; }

/**
 * Flowchart 2026-12-13, TICKET_RAG: a general question no flow answers is answered from the knowledge base (a grounded
 * answer with a citation, src/ai/ticketAgent.ts); not answerable → passed to the Manager. Other topics (leave,
 * documents …) stay with staff as before.
 */
async function generalAnswer(c: Ctx, s: TicketAutoState, details: string): Promise<TicketAutoState> {
  const kb = knowledgeBase();
  if (!kb) return s;
  if (c.replay) {
    await say(c, "*(replay: would answer from the knowledge base, or pass the ticket to the Manager)*");
    return { ...s, step: "done", note: "rag (replay)" };
  }
  const d = await handleTicket({ subject: c.ticket.subject, messages: [details] }, { kb });
  if (d.category !== "general") return s;
  if (d.action === "answer") {
    await say(c, d.reply);
    return { ...s, step: "done", note: `rag answer: ${d.note}` };
  }
  await passOn(c, d.reply, ["Manager"], `Ticket not answerable from the knowledge base (${d.note})`);
  return { ...s, step: "hr", note: `rag → Manager: ${d.note}` };
}

/** Act on a classified ticket: the first answer of the four flows. */
async function answer(c: Ctx, cls: Classified, details: string): Promise<TicketAutoState> {
  const s: TicketAutoState = { kind: cls.kind, step: "none", note: cls.why };
  switch (cls.kind) {
    case null:
      // Sensitive matters and quitting always stay with a person.
      if (ragLive() && cls.why !== "sensitive topic" && cls.why !== "discontinuation") return generalAnswer(c, s, details);
      return s;
    case "refund":
      await passOn(c, MSG.refund, ["Manager", "HR"], "Deposit refund question");
      return { ...s, step: "done" };
    case "completion": {
      if (completionLive() && !c.replay) {
        const cert = await certificate(c, { ...s, step: "none", alsoRefund: cls.alsoRefund }, "", true);
        if (cert) return cert;
      }
      const tenure = await prisma.tenureCompletion.findUnique({ where: { userId: c.ticket.openerId } }).catch(() => null);
      if (tenure?.handoverDone) {
        const roles = cls.alsoRefund ? ["Manager", "HR"] : ["Manager"];
        await passOn(c, MSG.completionHanded(Boolean(cls.alsoRefund)), roles, `Completion letter request; handover done per the Tenure Completed form${tenure.handoverDate ? ` (${tenure.handoverDate})` : ""}${cls.alsoRefund ? "; also asks about the deposit refund" : ""}`);
        return { ...s, step: "done", alsoRefund: cls.alsoRefund };
      }
      if (letterheadLive()) return letterhead(c, { ...s, step: "none", alsoRefund: cls.alsoRefund }, "");
      if (cls.alsoRefund) await passOn(c, MSG.completionAsk(letterheadPage(), true), ["Manager", "HR"], "Deposit refund question (in a completion letter ticket)");
      else await say(c, MSG.completionAsk(letterheadPage(), false));
      return { ...s, step: "asked", alsoRefund: cls.alsoRefund };
    }
    case "alt_account":
      await say(c, MSG.altAsk);
      return { ...s, step: "asked", text: details.slice(0, 1500) };
    case "handover":
      await say(c, MSG.handoverAsk);
      return { ...s, step: "asked" };
    case "inactive":
      // Off (TEAM_REPORTS_AUTO): the ticket stays with staff, as before.
      if (!teamReportsOn()) return { ...s, kind: null, note: "inactive member report; team reports off" };
      return inactiveResolve(c, s, [c.ticket.subject, details].filter(Boolean).join("\n"));
  }
}

/** Handover and account tickets start with their own questions, so they need no "tell me more" first. */
const ASKS_ITSELF: (TicketKind | null)[] = ["handover", "alt_account"];
/** Inactive-member reports ask who is meant themselves, but only when they are switched on (off = as before). */
const asksItself = (kind: TicketKind | null) => ASKS_ITSELF.includes(kind) || (kind === "inactive" && teamReportsOn());

/**
 * First answer, right after the ticket is created. Returns the state written, or null when nothing was done
 * (switched off, already handled, ticket not open). Never throws.
 * A ticket without real details (empty, "help", ".") is asked for them first (user 2026-12-13), unless it is
 * a handover or account ticket (those flows ask their own questions) or a sensitive matter / request to quit
 * (always left to a person). The reply is classified with the subject and answered like a new ticket.
 */
export async function startTicketAuto(guild: Guild, id: number, input: { subject: string; details: string }): Promise<TicketAutoState | null> {
  if (!ticketAutoLive()) return null;
  try {
    if (await readTicketState(id)) return null;
    const c = await load(guild, id);
    if (!c) return null;
    const classifier = ticketClassifier();
    if (!classifier) return null;
    const intentOf = (text: string) => classifier.classify(text);
    const cls = classifyTicket({ subject: input.subject, messages: [input.details] }, intentOf);
    let s: TicketAutoState;
    const heldBack = cls.why === "sensitive topic" || cls.why === "discontinuation";
    if (!hasDetails(input.details) && !heldBack && !asksItself(cls.kind)) {
      await say(c, MSG.askDetails);
      s = { kind: null, step: "asked_details", note: `no details (${cls.why})` };
    } else {
      s = await answer(c, cls, input.details);
    }
    await writeState(id, s);
    logger.info({ ticket: id, kind: s.kind, step: s.step, why: cls.why }, "Ticket answered automatically");
    return s;
  } catch (err) {
    logger.warn({ err, ticket: id }, "Automatic ticket answer failed; left for staff");
    return null;
  }
}

/** The details the bot asked for: classify them with the subject and answer like a new ticket (once). */
async function onDetails(c: Ctx, text: string): Promise<TicketAutoState> {
  const classifier = ticketClassifier();
  if (!classifier) return { kind: null, step: "none", note: "classifier unavailable" };
  const cls = classifyTicket({ subject: c.ticket.subject, messages: [text] }, (t) => classifier.classify(t));
  const s = await answer(c, cls, text);
  logger.info({ ticket: c.ticket.id, kind: s.kind, step: s.step, why: cls.why }, "Ticket answered after the details");
  return s;
}

/** The opener's reply to the bot's question. Returns the new state (null = nothing to do). Never throws. */
export async function handleTicketReply(guild: Guild, id: number, text: string): Promise<TicketAutoState | null> {
  if (!ticketAutoLive() || !text.trim()) return null;
  try {
    const state = await readTicketState(id);
    if (!state || !["asked_details", "inactive_ask", "inactive_confirm", "asked", "asked_again", "letter_details", "letter_again", "cert_details", "cert_again", "answered"].includes(state.step)) return null;
    if (state.step !== "asked_details" && !state.kind) return null;
    const c = await load(guild, id);
    if (!c) return null;
    let next = state;
    if (state.step === "asked_details") next = await onDetails(c, text);
    else if (state.kind === "inactive" && state.step === "inactive_confirm" && confirmsList(text)) next = await inactiveConfirmed(c, state);
    else if (state.kind === "inactive") next = await inactiveResolve(c, state, text);
    else if (state.kind === "alt_account") next = await handleAlt(c, state, text);
    else if (state.kind === "handover" && state.step !== "answered") {
      if (namesADay(text) || state.step === "asked_again") {
        await say(c, MSG.handoverDone);
        await notifyManager(c, text);
        next = { ...state, step: "done", note: "preferred day sent to the Manager" };
      } else {
        await say(c, MSG.handoverAskAgain);
        next = { ...state, step: "asked_again" };
      }
    } else if (state.kind === "completion" && (state.step === "letter_details" || state.step === "letter_again")) {
      if (saysHandedOver(text)) {
        next = await handedOver(c, state);
      } else {
        next = await letterhead(c, state, `${state.text ?? ""}\n${text}`.trim());
      }
    } else if (state.kind === "completion" && (state.step === "cert_details" || state.step === "cert_again")) {
      const all = `${state.text ?? ""}\n${text}`.trim();
      next = (await certificate(c, state, all, false)) ?? state;
      if (next === state) {
        await passOn(c, MSG.certificateHr, ["HR"], "Completion Certificate could not be made automatically: EMS stopped answering");
        next = { ...state, step: "hr", note: "completion certificate: EMS stopped answering" };
      }
    } else if (state.kind === "completion" && state.step === "asked") {
      const yn = yesNo(text);
      if (yn === true) {
        next = await handedOver(c, state);
      } else if (yn === false) {
        await say(c, state.letterSent ? MSG.completionNoSent : MSG.completionNo(letterheadPage()));
        next = { ...state, step: "done", note: "still working → letterhead" };
      }
    }
    if (next !== state) await writeState(id, next);
    return next;
  } catch (err) {
    logger.warn({ err, ticket: id }, "Could not handle the ticket reply; left for staff");
    return null;
  }
}

/** messageCreate: the opener's replies drive the conversation; a staff message makes the bot step aside. */
export async function onTicketChannelMessage(message: Message): Promise<void> {
  if (!ticketAutoLive() || !message.guild || message.author.bot) return;
  const name = "name" in message.channel ? String(message.channel.name ?? "") : "";
  if (!name.startsWith("ticket-")) return;
  const t = await prisma.ticket.findFirst({ where: { channelId: message.channelId }, select: { id: true, openerId: true, status: true } });
  if (!t) return;
  const state = await readTicketState(t.id);
  if (!state || ["done", "hr", "stopped", "none"].includes(state.step)) return;
  if (!state.kind && state.step !== "asked_details") return;
  if (t.status !== "open") {
    await writeState(t.id, { ...state, step: "stopped", note: "claimed by staff" });
    return;
  }
  if (message.author.id !== t.openerId) {
    const member = message.member ?? (await message.guild.members.fetch(message.author.id).catch(() => null));
    if (member && isStaff(member)) await writeState(t.id, { ...state, step: "stopped", note: "staff replied" });
    return;
  }
  await handleTicketReply(message.guild, t.id, message.content);
}

/* ───────────────────────── Approval gate (user 2026-12-21) ─────────────────────────
 * Projects that were already running before the automation (the last ~3 months) carry context the bot does not
 * have, so its answers there could be wrong. For those, the bot never writes in the ticket by itself: each reply
 * is posted as a draft in the staff approvals channel, and it reaches the intern only when a Manager or HR clicks
 * "Approve and send". New projects are answered directly: user 2026-12-22, "any project that starts after
 * 22/12/2026" (EMS projects.start_date, asked over the signed EMS route /project/start and cached for an hour;
 * the cut-off is TICKET_NEW_PROJECTS_AFTER, default 2026-12-22, strictly after). TICKET_NEW_PROJECTS (keys or names)
 * can add a project by hand. Fails closed: no project on record, no start date, or EMS not answering → approval.
 * TICKET_APPROVAL=off switches the gate off (all tickets answered directly, as before).
 * Account changes (alt_account) wait for the same click. Drafts live in BotSetting "ticketDraft:<key>".
 */
const DRAFT = "ticketDraft:";
type AssignHold = { args: Parameters<typeof assignRoles>[1]; where: string; from: string };
interface Draft {
  ticketId: number;
  content: string;
  pingRoles: string[];
  assign?: AssignHold;
  status: "pending" | "sent" | "dropped" | "failed";
  at: string;
  by?: string;
}

export const approvalOff = (env: Record<string, string | undefined> = process.env) => (env.TICKET_APPROVAL ?? "").trim().toLowerCase() === "off";
/** Pure. Lower-cased keys / names of the projects that are answered without approval. */
export const newProjects = (env: Record<string, string | undefined> = process.env): string[] =>
  (env.TICKET_NEW_PROJECTS ?? "").split(",").map((x) => x.trim().toLowerCase()).filter(Boolean);
/** Pure. A project (key and/or name) is a new one when either matches the list. */
export const isNewProject = (project: { key?: string | null; name?: string | null } | null | undefined, list: string[]): boolean =>
  Boolean(project && list.length && [project.key, project.name].some((x) => x && list.includes(x.trim().toLowerCase())));

/** Pure. The cut-off (YYYY-MM-DD): projects starting strictly after it are new. */
export const newProjectsAfter = (env: Record<string, string | undefined> = process.env) =>
  /^\d{4}-\d{2}-\d{2}$/.test(env.TICKET_NEW_PROJECTS_AFTER?.trim() ?? "") ? env.TICKET_NEW_PROJECTS_AFTER!.trim() : "2026-12-22";
/** Pure. A start date strictly after the cut-off; no date = not new (fail closed). */
export const startsAfterCutoff = (start: string | null | undefined, cutoff = newProjectsAfter()) =>
  Boolean(start && /^\d{4}-\d{2}-\d{2}$/.test(start) && start > cutoff);

const startCache = new Map<string, { at: number; start: string | null }>();
const START_TTL = 60 * 60 * 1000;
/** EMS start date of the project (cached 1 h; a failed lookup is cached 5 min so a down EMS is not hammered). */
async function projectStartDate(p: { key?: string | null; name?: string | null }): Promise<string | null> {
  const id = `${p.key ?? ""}|${p.name ?? ""}`;
  const hit = startCache.get(id);
  if (hit && Date.now() - hit.at < START_TTL) return hit.start;
  try {
    const r = await emsPost<{ found: boolean; start_date: string | null }>("/project/start", { key: p.key ?? undefined, name: p.name ?? undefined }, 4000);
    const start = r?.found ? r.start_date ?? null : null;
    startCache.set(id, { at: Date.now(), start });
    return start;
  } catch (err) {
    logger.warn({ err, project: p.key ?? p.name }, "Project start date not available from EMS; the reply needs approval");
    startCache.set(id, { at: Date.now() - START_TTL + 5 * 60 * 1000, start: null });
    return null;
  }
}
/** Tests clear the start-date cache. */
export function clearProjectStartCache() { startCache.clear(); }

/** The opener's project (roles first, then the saved profile) and whether replies need approval. Never throws. */
export async function approvalGate(guild: Guild, openerId: string): Promise<{ gated: boolean; project: string | null }> {
  if (approvalOff()) return { gated: false, project: null };
  try {
    const gm = await guild.members.fetch(openerId).catch(() => null);
    const fromRoles = gm ? deriveMembership(gm).project : undefined;
    let project: { key?: string | null; name?: string | null } | null = fromRoles ? { key: fromRoles.key, name: fromRoles.name } : null;
    if (!project) {
      const row = await prisma.member.findUnique({ where: { id: openerId }, select: { project: true } }).catch(() => null);
      if (row?.project) project = { key: org.projects.find((p) => p.name === row.project)?.key ?? null, name: row.project };
    }
    const name = project?.name ?? project?.key ?? null;
    if (isNewProject(project, newProjects())) return { gated: false, project: name };
    const started = project ? await projectStartDate(project) : null;
    return { gated: !startsAfterCutoff(started), project: name };
  } catch {
    return { gated: true, project: null };
  }
}

function approvalsChannel(guild: Guild): TextChannel | undefined {
  const name = process.env.TICKET_APPROVAL_CHANNEL?.trim();
  if (name) {
    const ch = guild.channels.cache.find((x) => x.type === ChannelType.GuildText && x.name === name) as TextChannel | undefined;
    if (ch) return ch;
  }
  return leaveApprovalsChannel(guild);
}

async function readDraft(key: string): Promise<Draft | null> {
  const row = await prisma.botSetting.findUnique({ where: { key: `${DRAFT}${key}` } });
  if (!row) return null;
  try { return JSON.parse(row.value) as Draft; } catch { return null; }
}
async function writeDraft(key: string, d: Draft) {
  const value = JSON.stringify(d);
  await prisma.botSetting.upsert({ where: { key: `${DRAFT}${key}` }, create: { key: `${DRAFT}${key}`, value }, update: { value } });
}

/** Pure. The text staff see: whose ticket, which project, the reply exactly as it would be sent. */
export function draftText(d: { ticketId: number; subject: string; openerId: string; channelId?: string | null; project?: string | null; content: string; pingRoles: string[]; assign?: AssignHold }): string {
  const quoted = d.content.split("\n").map((l) => `> ${l}`).join("\n");
  const lines = [
    `📝 **Draft reply for Ticket #${d.ticketId}** (${d.subject.slice(0, 80)}) · <@${d.openerId}>${d.channelId ? ` · <#${d.channelId}>` : ""}`,
    `Project: **${d.project ?? "not on record"}** (running project: a Manager or HR must approve before the intern sees this)`,
    quoted,
  ];
  if (d.pingRoles.length) lines.push(`On send, these roles are pinged in the ticket: ${d.pingRoles.join(", ")}`);
  if (d.assign) lines.push(`On send, the account is also updated to **${d.assign.where}** (matched the ${d.assign.from} record).`);
  return lines.join("\n").slice(0, 1990);
}

/** The draft goes to staff instead of the ticket. Returns true when it was queued (the flow goes on as if sent). */
async function queueDraft(c: Ctx, content: string, pingRoles: string[], files: File[], assign?: AssignHold): Promise<boolean> {
  const ch = approvalsChannel(c.guild);
  if (!ch) {
    logger.warn({ ticket: c.ticket.id }, "Approvals channel missing; the draft ticket reply was not posted and the ticket stays with staff");
    return false;
  }
  const key = `${c.ticket.id}-${Date.now().toString(36)}${Math.floor(Math.random() * 1e4).toString(36)}`;
  await writeDraft(key, { ticketId: c.ticket.id, content, pingRoles, assign, status: "pending", at: new Date().toISOString() });
  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder().setCustomId(`ticketDraft:send:${key}`).setLabel("Approve and send").setStyle(ButtonStyle.Success),
    new ButtonBuilder().setCustomId(`ticketDraft:drop:${key}`).setLabel("Discard (staff handle it)").setStyle(ButtonStyle.Secondary),
  );
  const text = draftText({ ticketId: c.ticket.id, subject: c.ticket.subject, openerId: c.ticket.openerId, channelId: c.ch?.id ?? c.ticket.channelId, project: c.project, content, pingRoles, assign });
  return ch
    .send({ content: text, components: [row], allowedMentions: { parse: [] }, ...(files.length ? { files } : {}) })
    .then(() => { logger.info({ ticket: c.ticket.id, key }, "Ticket reply held for approval"); return true; })
    .catch((err) => { logger.warn({ err, ticket: c.ticket.id }, "Could not post the draft ticket reply"); return false; });
}

const draftId = (customId: string) => /^ticketDraft:(send|drop):([\w-]+)$/.exec(customId);

/** Approve and send / Discard on a draft. Only Manager, HR, Founder or an administrator may click. */
export const ticketDraftHandler: InteractionHandler = {
  id: "ticket-draft",
  ack: "self",
  matches: (i) => i.isButton() && Boolean(draftId(i.customId)),
  async handle(i) {
    if (!i.isButton() || !i.guild) return;
    const m = draftId(i.customId);
    if (!m) return;
    const [, choice, key] = m as unknown as [string, "send" | "drop", string];
    const member = await i.guild.members.fetch(i.user.id).catch(() => null);
    if (!member || !isStaff(member)) {
      await i.reply({ content: "Only a Manager or HR can approve ticket replies.", flags: MessageFlags.Ephemeral }).catch(() => {});
      return;
    }
    await i.deferUpdate().catch(() => {});
    const d = await readDraft(key);
    if (!d || d.status !== "pending") {
      await i.followUp({ content: "This draft was already handled.", flags: MessageFlags.Ephemeral }).catch(() => {});
      return;
    }
    const base = i.message.content;
    const stamp = (line: string) => i.message.edit({ content: `${base}\n\n${line}`.slice(0, 1990), components: [], allowedMentions: { parse: [] } }).catch(() => {});
    if (choice === "drop") {
      await writeDraft(key, { ...d, status: "dropped", by: i.user.id });
      const s = await readTicketState(d.ticketId);
      if (s) await writeState(d.ticketId, { ...s, step: "stopped", note: "draft discarded by staff" });
      await stamp(`🗑️ Discarded by <@${i.user.id}>. The bot steps aside; staff handle this ticket.`);
      return;
    }
    const t = await prisma.ticket.findUnique({ where: { id: d.ticketId } });
    const s = await readTicketState(d.ticketId);
    if (!t || t.status !== "open" || s?.step === "stopped") {
      await writeDraft(key, { ...d, status: "failed", by: i.user.id });
      await stamp(`⚠️ Not sent: the ticket is closed, claimed or taken over by staff.`);
      return;
    }
    const c: Ctx = { guild: i.guild, ticket: { id: t.id, openerId: t.openerId, channelId: t.channelId, subject: t.subject }, ch: await channelOf(i.guild, t.channelId), replay: false, gated: false };
    if (d.assign) {
      const gm = await i.guild.members.fetch(t.openerId).catch(() => null);
      if (!gm) {
        await writeDraft(key, { ...d, status: "failed", by: i.user.id });
        await stamp(`⚠️ Not sent: the intern is no longer in the server, so the account was not changed.`);
        return;
      }
      const res = await assignRoles(gm, d.assign.args);
      if (res.missing.length) logger.warn({ ticket: t.id, missing: res.missing }, "Some roles for the approved account update do not exist");
    }
    const files = [...i.message.attachments.values()].map((a) => ({ attachment: a.url, name: a.name }));
    const sent = await say(c, d.content, d.pingRoles, files as unknown as File[]);
    await writeDraft(key, { ...d, status: sent ? "sent" : "failed", by: i.user.id });
    await stamp(sent ? `✅ Approved and sent by <@${i.user.id}>${d.assign ? `; account updated to ${d.assign.where}` : ""}.` : `⚠️ Approved by <@${i.user.id}> but the bot could not post in the ticket; please reply there yourself.`);
  },
};
