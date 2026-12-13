import { join } from "node:path";
import { ChannelType, PermissionFlagsBits, type Guild, type GuildMember, type Message, type TextBasedChannel, type TextChannel } from "discord.js";
import { prisma } from "../core/db.js";
import { logger } from "../core/logger.js";
import { org } from "../config/loader.js";
import { isStaff } from "../lib/rbac.js";
import { deriveMembership } from "../lib/membership.js";
import { assignRoles } from "../services/onboarding.js";
import { leaveApprovalsChannel } from "../services/leave.js";
import { memberEmail } from "../services/memberEmail.js";
import { dmPaused } from "../services/notify.js";
import {
  LETTERHEAD_PAGE_DEFAULT, MSG, classifyTicket, hasDetails, decideAlt, missingAltDetails, namesADay, parseAltDetails, yesNo,
  type AltOutcome, type AltRecords, type Classified, type TicketKind,
} from "../ai/ticketRules.js";
import { TicketRag } from "../ai/ticketRag.js";

/**
 * Automatic answers for four kinds of support tickets (user's rules, 2026-12-13; rules in src/ai/ticketRules.ts):
 *
 *   completion   handover done (Tenure Completed form) → passed to the Manager; otherwise the intern is told the
 *                letter comes after the handover and how to make a letterhead letter in EMS meanwhile; a later
 *                "yes, handed over" → passed to the Manager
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
export const letterheadPage = (env: Record<string, string | undefined> = process.env) => env.EMS_LETTERHEAD_PAGE?.trim() || LETTERHEAD_PAGE_DEFAULT;

type Step = "asked_details" | "asked" | "asked_again" | "answered" | "done" | "hr" | "stopped" | "none";
export interface TicketAutoState {
  kind: TicketKind | null;
  step: Step;
  alsoRefund?: boolean;
  /** alt_account: everything the intern has replied so far (details may come over several messages) */
  text?: string;
  /** outcome note for the audit trail */
  note?: string;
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
}

async function channelOf(guild: Guild, id: string | null): Promise<TextBasedChannel | null> {
  if (!id) return null;
  const c = guild.channels.cache.get(id) ?? (await guild.channels.fetch(id).catch(() => null));
  return c && c.isTextBased() ? (c as TextBasedChannel) : null;
}

function roleIds(guild: Guild, names: string[]): string[] {
  return names.map((n) => guild.roles.cache.find((r) => r.name === n)?.id).filter((x): x is string => !!x);
}

/** A reply to the intern in the ticket; `pingRoles` are mentioned under it (not in replays). */
async function say(c: Ctx, content: string, pingRoles: string[] = []) {
  if (!c.ch || !("send" in c.ch)) return;
  const roles = c.replay ? [] : roleIds(c.guild, pingRoles);
  const head = c.replay ? "" : `<@${c.ticket.openerId}> `;
  const tail = roles.length ? `\n${roles.map((r) => `<@&${r}>`).join(" ")} this ticket needs you.` : c.replay && pingRoles.length ? `\n*(would ping: ${pingRoles.join(", ")})*` : "";
  await c.ch
    .send({ content: `${head}${content}${tail}`.slice(0, 1990), allowedMentions: { users: c.replay ? [] : [c.ticket.openerId], roles } })
    .catch((err) => logger.warn({ err, ticket: c.ticket.id }, "Could not post the automatic ticket reply"));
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
async function passOn(c: Ctx, reply: string, roles: string[], line: string) {
  await letIn(c, roles);
  await say(c, reply, roles);
  await staffNote(c, leaveApprovalsChannel(c.guild), "leave-approvals", `${line} (${roles.join(" + ")})`);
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
  const res = await assignRoles(gm, { batch: outcome.batch, projectKey: outcome.key, moduleNum: outcome.module, podNum: outcome.pod });
  if (res.missing.length) logger.warn({ ticket: c.ticket.id, missing: res.missing }, "Some roles for the account update do not exist");
  await say(c, MSG.altUpdated(where(outcome)));
  await staffNote(c, leaveApprovalsChannel(c.guild), "leave-approvals", `Account updated automatically: ${where(outcome)} (matched the ${outcome.from} record)`);
  return { ...state, step: "answered", text: all, note: `updated from ${outcome.from}` };
}

async function load(guild: Guild, id: number): Promise<Ctx | null> {
  const t = await prisma.ticket.findUnique({ where: { id } });
  if (!t || t.guildId !== guild.id || t.status !== "open") return null;
  return { guild, ticket: { id: t.id, openerId: t.openerId, channelId: t.channelId, subject: t.subject }, ch: await channelOf(guild, t.channelId), replay: await isReplay(id) };
}

/** Act on a classified ticket: the first answer of the four flows. */
async function answer(c: Ctx, cls: Classified, details: string): Promise<TicketAutoState> {
  const s: TicketAutoState = { kind: cls.kind, step: "none", note: cls.why };
  switch (cls.kind) {
    case null:
      return s;
    case "refund":
      await passOn(c, MSG.refund, ["Manager", "HR"], "Deposit refund question");
      return { ...s, step: "done" };
    case "completion": {
      const tenure = await prisma.tenureCompletion.findUnique({ where: { userId: c.ticket.openerId } }).catch(() => null);
      if (tenure?.handoverDone) {
        const roles = cls.alsoRefund ? ["Manager", "HR"] : ["Manager"];
        await passOn(c, MSG.completionHanded(Boolean(cls.alsoRefund)), roles, `Completion letter request; handover done per the Tenure Completed form${tenure.handoverDate ? ` (${tenure.handoverDate})` : ""}${cls.alsoRefund ? "; also asks about the deposit refund" : ""}`);
        return { ...s, step: "done", alsoRefund: cls.alsoRefund };
      }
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
  }
}

/** Handover and account tickets start with their own questions, so they need no "tell me more" first. */
const ASKS_ITSELF: (TicketKind | null)[] = ["handover", "alt_account"];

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
    if (!hasDetails(input.details) && !heldBack && !ASKS_ITSELF.includes(cls.kind)) {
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
    if (!state || !["asked_details", "asked", "asked_again", "answered"].includes(state.step)) return null;
    if (state.step !== "asked_details" && !state.kind) return null;
    const c = await load(guild, id);
    if (!c) return null;
    let next = state;
    if (state.step === "asked_details") next = await onDetails(c, text);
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
    } else if (state.kind === "completion" && state.step === "asked") {
      const yn = yesNo(text);
      if (yn === true) {
        await passOn(c, MSG.completionYes, ["Manager"], "Completion letter request; the intern says the handover is done, please confirm");
        next = { ...state, step: "done", note: "says handed over → Manager" };
      } else if (yn === false) {
        await say(c, MSG.completionNo(letterheadPage()));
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
