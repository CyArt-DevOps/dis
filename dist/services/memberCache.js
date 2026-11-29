import { logger } from "../core/logger.js";
/**
 * /v1/members derives leadership from guild.members.cache, which is only
 * complete after a full fetch. Until one succeeds the endpoint answers 503 so
 * EMS never sees every lead as a non-lead.
 */
let ready = false;
let warming = false;
let timer = null;
export function markMembersReady() {
    ready = true;
}
export function membersReady() {
    return ready;
}
export function resetMemberCacheForTests() {
    ready = false;
    warming = false;
    if (timer)
        clearTimeout(timer);
    timer = null;
}
/** Retry delay after the Nth failure (0-based): 30s, 60s, 120s... capped at 10 min. */
export function warmDelayMs(failures) {
    return Math.min(30_000 * 2 ** failures, 600_000);
}
export async function warmMemberCache(guild, failures = 0) {
    warming = true;
    try {
        await guild.members.fetch();
        warming = false;
        markMembersReady();
    }
    catch (err) {
        const delay = warmDelayMs(failures);
        logger.warn({ err, retryInMs: delay }, "Guild member fetch failed; will retry");
        timer = setTimeout(() => void warmMemberCache(guild, failures + 1), delay);
        timer.unref();
    }
}
/**
 * After a gateway reconnect with a new session (shardReady) or the guild coming back (guildAvailable) the member
 * cache may have lost people, and a lost lead would look like a non-lead (2026-11-28: every Team Lead and Pod Rep
 * was ended in EMS). Mark the cache not ready (/v1/members answers 503 meanwhile) and fetch everyone again.
 * No-op while a warm-up is already running.
 */
export function rewarmMemberCache(guild, reason) {
    if (warming)
        return false;
    ready = false;
    if (timer)
        clearTimeout(timer);
    timer = null;
    logger.info({ reason }, "Re-fetching guild members after reconnect");
    void warmMemberCache(guild);
    return true;
}
//# sourceMappingURL=memberCache.js.map