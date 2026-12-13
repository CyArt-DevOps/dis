import { ActionRowBuilder, ButtonBuilder, ButtonStyle } from "discord.js";

/**
 * The Acknowledge button on an EMS warning sent through the delivery ladder (EMS WARNING_LADDER; see
 * services/warningDelivery.ts). Its id carries the EMS uid and the member's Discord id, so no table is needed:
 * `notice-ack:<uid>:<member id>` (under Discord's 100-character limit).
 */
export const NOTICE_ACK_PREFIX = "notice-ack:";

/** Pure. The button row for a ladder warning. */
export function noticeAckRow(uid: string, userId: string): ActionRowBuilder<ButtonBuilder> {
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder().setCustomId(`${NOTICE_ACK_PREFIX}${uid}:${userId}`).setLabel("Acknowledge").setStyle(ButtonStyle.Primary)
  );
}

/** Pure. { uid, userId } from a notice button id, or null. */
export function parseNoticeAck(customId: string): { uid: string; userId: string } | null {
  const m = /^notice-ack:([0-9a-f-]{36}):(\d{15,25})$/i.exec(customId);
  return m ? { uid: m[1]!, userId: m[2]! } : null;
}
