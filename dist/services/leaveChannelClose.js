import { prisma } from "../core/db.js";
import { logger } from "../core/logger.js";
/**
 * Delayed closing of leave channels (user 2026-12-13): a rejected request's channel stays open for
 * at least LEAVE_REJECT_CLOSE_HOURS (default 6) so the intern can read the reason and reply; an approved
 * one still closes after 15 seconds. The due time is stored in BotSetting "leaveClose:<channelId>" =
 * { guildId, at }, so a restart never loses or skips a close. A 5-minute sweep deletes due channels.
 */
const PREFIX = "leaveClose:";
const SWEEP_MS = 5 * 60_000;
export const DEFAULT_REJECT_CLOSE_HOURS = 6;
/** Pure. Hours a rejected leave channel stays open; unset, empty or below 6 → 6 (never shorter). */
export function rejectCloseHours(env = process.env) {
    const raw = String(env.LEAVE_REJECT_CLOSE_HOURS ?? "").trim();
    const h = raw === "" ? NaN : Number(raw);
    return Number.isFinite(h) && h >= DEFAULT_REJECT_CLOSE_HOURS ? h : DEFAULT_REJECT_CLOSE_HOURS;
}
export async function scheduleLeaveChannelClose(guildId, channelId, at) {
    const value = JSON.stringify({ guildId, at: at.toISOString() });
    const key = `${PREFIX}${channelId}`;
    await prisma.botSetting.upsert({ where: { key }, create: { key, value }, update: { value } });
}
/** Delete every leave channel whose close time has passed. Returns how many were closed. */
export async function closeDueLeaveChannels(client, now = new Date()) {
    const rows = await prisma.botSetting.findMany({ where: { key: { startsWith: PREFIX } } });
    let closed = 0;
    for (const r of rows) {
        let due = {};
        try {
            due = JSON.parse(r.value);
        }
        catch { /* bad row: drop it below */ }
        if (due.at && new Date(due.at).getTime() > now.getTime())
            continue;
        const channelId = r.key.slice(PREFIX.length);
        const guild = due.guildId ? client.guilds.cache.get(due.guildId) : undefined;
        const ch = guild?.channels.cache.get(channelId) ?? (await guild?.channels.fetch(channelId).catch(() => null));
        if (ch) {
            try {
                await ch.delete("Leave request resolved");
                closed++;
            }
            catch (err) {
                logger.warn({ err, channel: channelId }, "Could not delete the leave channel; will retry");
                continue;
            }
        }
        await prisma.botSetting.delete({ where: { key: r.key } }).catch(() => { });
    }
    return closed;
}
let timer = null;
export function startLeaveCloseSweep(client) {
    if (timer)
        return;
    const run = () => void closeDueLeaveChannels(client).then((n) => n && logger.info({ closed: n }, "Leave channels closed after their wait"))
        .catch((err) => logger.warn({ err }, "Leave channel close sweep failed"));
    run();
    timer = setInterval(run, SWEEP_MS);
    timer.unref?.();
}
export function stopLeaveCloseSweep() {
    if (timer)
        clearInterval(timer);
    timer = null;
}
//# sourceMappingURL=leaveChannelClose.js.map