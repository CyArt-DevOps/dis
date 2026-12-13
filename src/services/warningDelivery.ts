import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  MessageFlags,
  type Guild,
  type Interaction,
} from "discord.js";
import { env } from "../config/env.js";
import { prisma } from "../core/db.js";
import { logger } from "../core/logger.js";
import { botClient, botGuild } from "../core/botClient.js";
import type { InteractionHandler } from "../core/registry.js";
import { postInPrivateThread } from "./notify.js";
import { enqueueEvent } from "./emsOutbox.js";
import { WARN_ACK_PREFIX } from "./warnings.js";
import { NOTICE_ACK_PREFIX, noticeAckRow, parseNoticeAck } from "../lib/noticeAck.js";

export { NOTICE_ACK_PREFIX, noticeAckRow, parseNoticeAck };

/**
 * Warning delivery ladder (user rule 2026-12-13, D4/D5). EMS owns the ladder and its clock (api
 * services/warningDelivery.js): DM first; no acknowledgement within WARNING_LADDER_STEP_HOURS (6 h) or the DM failed →
 * a private thread in the server; still nothing → email (EMS sends it). The bot only acts when EMS asks:
 *
 *   noticeAckRow(uid, userId)      the Acknowledge button EMS asks for on a warning DM (POST /dm { ackUid }).
 *                                  Pressing it → event notice.acknowledged { uid, discordUserId } to EMS. Stateless: the
 *                                  button's id carries the uid and the member's id, so no table is needed.
 *   threadNotice(...)              POST /notices/thread: the same warning text in a private thread, with the button.
 *   threadTeamWarning(uid, ...)    POST /team-warns/:uid/thread: a team-report warning (Warn row) in a private thread,
 *                                  with its own Acknowledge button (warnings.ts handles that one).
 *
 * Nothing here runs unless EMS calls it (EMS switch WARNING_LADDER, off by default).
 */

export class DeliveryError extends Error {
  constructor(public readonly code: "bot_offline" | "not_found" | "not_deliverable", message: string) {
    super(message);
  }
}

export interface ThreadNoticeInput {
  discordUserId: string;
  content: string;
  ackUid?: string;
  threadName?: string;
}

/** EMS ladder step 2 for a warning DM: the text in a private thread (with the button when EMS gave an ackUid). */
export async function threadNotice(input: ThreadNoticeInput, guild: Guild | null = botGuild(env.DISCORD_GUILD_ID)): Promise<{ via: "thread"; channelId: string | null }> {
  if (!guild || !botClient()) throw new DeliveryError("bot_offline", "The bot is offline; try again later.");
  const embed = new EmbedBuilder().setColor(0xf97316).setTitle("Warning").setDescription(input.content.slice(0, 4000)).setTimestamp(new Date());
  const d = await postInPrivateThread(guild, input.discordUserId, {
    embeds: [embed],
    components: input.ackUid ? [noticeAckRow(input.ackUid, input.discordUserId)] : undefined,
    threadName: (input.threadName ?? "Warning").slice(0, 90),
  });
  if (d.via === "none") throw new DeliveryError("not_deliverable", "No private thread could be opened for this member.");
  return { via: "thread", channelId: d.channelId };
}

/**
 * EMS ladder step 2 for a team-report warning: the warning again in a private thread, with the same Acknowledge button.
 * Only while it is open ("sent"); an acknowledged one answers so (EMS records it); any other state is returned as is.
 */
export async function threadTeamWarning(
  uid: string,
  input: { title: string; body: string },
  guild: Guild | null = botGuild(env.DISCORD_GUILD_ID)
): Promise<{ status: string; via?: "thread"; acknowledgedAt?: string | null }> {
  if (!guild || !botClient()) throw new DeliveryError("bot_offline", "The bot is offline; try again later.");
  const w = await prisma.warn.findUnique({ where: { externalUid: uid } });
  if (!w) throw new DeliveryError("not_found", "No warning with this uid.");
  if (w.status === "acknowledged") return { status: "acknowledged", acknowledgedAt: w.acknowledgedAt?.toISOString() ?? null };
  if (w.status !== "sent") return { status: w.status };
  const due = w.ackDueAt ?? new Date();
  const embed = new EmbedBuilder()
    .setColor(0xf97316)
    .setTitle(input.title.slice(0, 250))
    .setDescription(input.body.replaceAll("{deadline}", `<t:${Math.floor(due.getTime() / 1000)}:f>`).slice(0, 4000))
    .setFooter({ text: `Warning #${w.id}` })
    .setTimestamp(new Date());
  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder().setCustomId(`${WARN_ACK_PREFIX}${w.id}`).setLabel("Acknowledge").setStyle(ButtonStyle.Primary)
  );
  const d = await postInPrivateThread(guild, w.userId, { embeds: [embed], components: [row], threadName: `Warning #${w.id}` });
  if (d.via === "none") throw new DeliveryError("not_deliverable", "No private thread could be opened for this member.");
  logger.info({ warn: w.id }, "Team-report warning posted in a private thread (delivery ladder)");
  return { status: "sent", via: "thread" };
}

/** The Acknowledge button on a ladder warning DM / thread: tell EMS (it records the acknowledgement and stops the ladder). */
export const noticeAckHandler: InteractionHandler = {
  id: "notice-ack",
  matches: (i: Interaction) => i.isButton() && i.customId.startsWith(NOTICE_ACK_PREFIX),
  async handle(i: Interaction) {
    if (!i.isButton()) return;
    const p = parseNoticeAck(i.customId);
    if (!p || p.userId !== i.user.id) {
      await i.reply({ content: "This warning isn't addressed to you.", flags: MessageFlags.Ephemeral });
      return;
    }
    await enqueueEvent("notice.acknowledged", { uid: p.uid, discordUserId: i.user.id, acknowledgedAt: new Date().toISOString() });
    const done = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder().setCustomId(`${NOTICE_ACK_PREFIX}done`).setLabel("Acknowledged").setStyle(ButtonStyle.Success).setDisabled(true)
    );
    await i.update({ components: [done] });
    await i.followUp({ content: "Thank you. Your acknowledgement has been recorded.", flags: MessageFlags.Ephemeral });
  },
};
