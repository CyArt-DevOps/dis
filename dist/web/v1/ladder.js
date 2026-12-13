import express from "express";
import { z } from "zod";
import { env } from "../../config/env.js";
import { org } from "../../config/loader.js";
import { prisma } from "../../core/db.js";
import { logger } from "../../core/logger.js";
import { botClient, botGuild } from "../../core/botClient.js";
import { dmPaused, pauseDms } from "../../services/notify.js";
import { getAutoWarn, setAutoWarn } from "../../services/autoWarn.js";
import { removeMemberForEms, revokeAllWarnings, WarningError } from "../../services/warnings.js";
import { noticeAckRow } from "../../lib/noticeAck.js";
/**
 * Strictness ladder endpoints for EMS (Phase 4 §8), mounted on /api/v1 behind the
 * Bearer guard. EMS decides everything; the bot only:
 *   POST   /dm                  delivers one DM a person reviewed and sent in EMS
 *   GET|PUT /settings/auto-warn switches its own automatic warnings off per project
 *   POST   /warns, DELETE /warns/:uid  mirrors an EMS formal warning as a Warn row
 *                               (source "ems", status "sent"; the bot sends no DM)
 * Errors: { error: <code>, message, issues? }.
 *
 * The JSON parser is attached per route (not router-wide): this router is mounted
 * at the v1 root, so a router-level parser would run for every later v1 route too.
 */
export const ladderRouter = express.Router();
const json = express.json({ limit: "64kb" });
const discordId = z.string().regex(/^\d{15,25}$/, "must be a Discord id");
const uidSchema = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, "must be a UUID");
// ackUid (warning delivery ladder, EMS WARNING_LADDER): the DM carries an Acknowledge button that tells EMS.
const dmSchema = z.object({ discordUserId: discordId, content: z.string().trim().min(1).max(2000), ackUid: uidSchema.optional() });
const autoWarnSchema = z.object({
    disabledProjects: z.union([z.literal("all"), z.array(z.string().min(1).max(64)).max(200)]),
});
const warnSchema = z.object({
    uid: uidSchema,
    discordUserId: discordId,
    reason: z.string().trim().min(5).max(1500),
    kind: z.enum(["conduct", "hours", "other"]).default("conduct"),
    issuedBy: z.string().trim().min(2).max(80).optional(),
});
const revokeSchema = z.object({ reason: z.string().trim().min(3).max(1000).optional() });
const fail = (res, status, error, message, extra = {}) => res.status(status).json({ error, message, ...extra });
const invalid = (res, err) => fail(res, 400, "invalid", "Request body is invalid.", {
    issues: err.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`),
});
const isUniqueClash = (e) => e?.code === "P2002";
/** Discord API error → short reason EMS shows next to "DM failed". */
export function dmFailReason(err) {
    const code = err?.code;
    if (code === 50007)
        return "dms_closed"; // Cannot send messages to this user
    if (code === 10013)
        return "unknown_user";
    if (code === 20026)
        return "bot_quarantined";
    return String(err?.message ?? err).slice(0, 200);
}
/** One DM per person per window: a timed-out send may still land, so a quick retry must not double it. */
const DM_WINDOW_MS = 30_000;
const lastDmAt = new Map();
/** Shorter than EMS's 20 s axios timeout, so EMS gets our answer rather than its own timeout. */
let dmSendTimeoutMs = 12_000;
export function resetDmThrottleForTests() {
    lastDmAt.clear();
}
export function setDmSendTimeoutForTests(ms) {
    dmSendTimeoutMs = ms;
}
class SendTimeout extends Error {
}
function withTimeout(p, ms) {
    let timer;
    return Promise.race([
        p,
        new Promise((_, reject) => {
            timer = setTimeout(() => reject(new SendTimeout(`no answer from Discord in ${ms} ms`)), ms);
        }),
    ]).finally(() => clearTimeout(timer));
}
/**
 * One plain-text DM (no mentions are pinged). No thread fallback: EMS records the failure.
 *   200 { ok }                       delivered
 *   422 dm_failed { reason }         won't deliver: dms_closed | not_in_guild | unknown_user | bot_quarantined | dm_paused | <discord message>
 *   429 rate_limited                 a DM to this person was attempted < 30 s ago (Retry-After set)
 *   503 bot_offline | bot_unavailable | send_timeout   transient; retry later (send_timeout: it may still arrive)
 */
ladderRouter.post("/dm", json, async (req, res) => {
    const parsed = dmSchema.safeParse(req.body ?? {});
    if (!parsed.success)
        return invalid(res, parsed.error);
    const { discordUserId, content, ackUid } = parsed.data;
    const client = botClient();
    const guild = botGuild(env.DISCORD_GUILD_ID);
    if (!client || !guild)
        return fail(res, 503, "bot_offline", "The bot is offline; try again later.");
    if (dmPaused())
        return fail(res, 422, "dm_failed", "Discord has paused this bot's DMs.", { reason: "dm_paused" });
    const last = lastDmAt.get(discordUserId);
    if (last !== undefined && Date.now() - last < DM_WINDOW_MS) {
        res.setHeader("Retry-After", String(Math.ceil((DM_WINDOW_MS - (Date.now() - last)) / 1000)));
        return fail(res, 429, "rate_limited", "A DM to this person was just sent; wait 30 seconds before sending another.");
    }
    let member;
    try {
        member = await guild.members.fetch(discordUserId);
    }
    catch (err) {
        const code = err?.code;
        if (code === 10007)
            return fail(res, 422, "dm_failed", "This person is not in the Discord server.", { reason: "not_in_guild" });
        if (code === 10013)
            return fail(res, 422, "dm_failed", "Discord has no such user.", { reason: "unknown_user" });
        logger.warn({ err, user: discordUserId }, "EMS DM: member lookup failed");
        return fail(res, 503, "bot_unavailable", `Discord lookup failed: ${String(err?.message ?? err).slice(0, 200)}`);
    }
    lastDmAt.set(discordUserId, Date.now());
    for (const [id, at] of lastDmAt)
        if (Date.now() - at >= DM_WINDOW_MS)
            lastDmAt.delete(id);
    try {
        const components = ackUid ? [noticeAckRow(ackUid, discordUserId)] : undefined;
        await withTimeout(member.send({ content, components, allowedMentions: { parse: [] } }), dmSendTimeoutMs);
    }
    catch (err) {
        if (err instanceof SendTimeout) {
            logger.warn({ user: discordUserId }, "EMS DM timed out (may still be delivered)");
            return fail(res, 503, "send_timeout", "Discord did not confirm the DM in time; it may still arrive. Check before resending.");
        }
        // 20026 = DM quarantine: back off bot-wide like notify.ts. 50007 (DMs closed)
        // is one person's privacy setting, so it does not pause anyone else's DMs.
        if (err?.code === 20026)
            pauseDms();
        const reason = dmFailReason(err);
        logger.warn({ user: discordUserId, reason }, "EMS DM failed");
        return fail(res, 422, "dm_failed", "The DM could not be delivered.", { reason });
    }
    return res.json({ ok: true });
});
ladderRouter.get("/settings/auto-warn", async (_req, res) => {
    res.json(await getAutoWarn());
});
/** Replace the list. Unknown project keys are stored too (EMS may know a project first) and reported back. */
ladderRouter.put("/settings/auto-warn", json, async (req, res) => {
    const parsed = autoWarnSchema.safeParse(req.body ?? {});
    if (!parsed.success)
        return invalid(res, parsed.error);
    const saved = await setAutoWarn(parsed.data);
    const known = new Set(org.projects.map((p) => p.key));
    const unknown = saved.disabledProjects === "all" ? [] : saved.disabledProjects.filter((k) => !known.has(k));
    logger.info({ disabledProjects: saved.disabledProjects }, "Auto-warn switch updated by EMS");
    res.json({ ...saved, unknown });
});
const warnOut = (w) => ({ id: w.id, uid: w.externalUid, status: w.status });
/** Mirror an EMS formal warning. Same uid again → 200 with the stored row, never a duplicate. */
ladderRouter.post("/warns", json, async (req, res) => {
    const parsed = warnSchema.safeParse(req.body ?? {});
    if (!parsed.success)
        return invalid(res, parsed.error);
    const b = parsed.data;
    const existing = await prisma.warn.findUnique({ where: { externalUid: b.uid } });
    if (existing)
        return res.status(200).json(warnOut(existing));
    try {
        const row = await prisma.warn.create({
            data: {
                guildId: env.DISCORD_GUILD_ID,
                userId: b.discordUserId,
                modId: "ems",
                source: "ems",
                kind: b.kind,
                status: "sent",
                sentAt: new Date(),
                issuedBy: b.issuedBy ?? "EMS warnings",
                reason: b.reason,
                externalUid: b.uid,
            },
        });
        return res.status(201).json(warnOut(row));
    }
    catch (err) {
        if (!isUniqueClash(err))
            throw err;
        const raced = await prisma.warn.findUnique({ where: { externalUid: b.uid } });
        if (raced)
            return res.status(200).json(warnOut(raced));
        throw err;
    }
});
/** Revoke a mirrored warning (no longer a strike in the bot). Idempotent: already revoked or dismissed → 200, no change. */
ladderRouter.delete("/warns/:uid", json, async (req, res) => {
    const uid = uidSchema.safeParse(req.params.uid);
    if (!uid.success)
        return fail(res, 400, "invalid", "uid must be a UUID.");
    const parsed = revokeSchema.safeParse(req.body ?? {});
    if (!parsed.success)
        return invalid(res, parsed.error);
    const w = await prisma.warn.findUnique({ where: { externalUid: uid.data } });
    if (!w)
        return fail(res, 404, "not_found", "No warning with this uid.");
    if (w.status === "revoked" || w.status === "dismissed")
        return res.json(warnOut(w));
    const row = await prisma.warn.update({ where: { id: w.id }, data: { status: "revoked", reviewedBy: "ems" } });
    await prisma.warnNote.create({
        data: { warnId: w.id, author: "EMS", body: parsed.data.reason ?? "Revoked in EMS (strike excused or voided).", kind: "revoke", notified: false },
    });
    return res.json(warnOut(row));
});
const removeSchema = z.object({ reason: z.string().trim().min(5).max(1000) });
const revokeAllSchema = z.object({ reason: z.string().trim().min(3).max(1000) });
/**
 * EMS ended this person's internship (terminated / absconded): remove them from the server.
 *   200 { removed, alreadyGone }       removed now, or no longer in the server (idempotent)
 *   422 not_removable { message }      the bot cannot kick them (role above the bot, owner …)
 *   503 bot_offline                     retry later
 */
ladderRouter.post("/members/:discordUserId/remove", json, async (req, res) => {
    const id = discordId.safeParse(req.params.discordUserId);
    if (!id.success)
        return fail(res, 400, "invalid", "discordUserId must be a Discord id.");
    const parsed = removeSchema.safeParse(req.body ?? {});
    if (!parsed.success)
        return invalid(res, parsed.error);
    if (!botGuild(env.DISCORD_GUILD_ID))
        return fail(res, 503, "bot_offline", "The bot is offline; try again later.");
    try {
        const r = await removeMemberForEms(env.DISCORD_GUILD_ID, id.data, parsed.data.reason, "EMS");
        if (!r.removed)
            return fail(res, 422, "not_removable", r.error ?? "The member could not be removed.");
        return res.json({ removed: true, alreadyGone: r.alreadyGone });
    }
    catch (err) {
        if (err instanceof WarningError)
            return fail(res, 503, "bot_offline", err.message);
        throw err;
    }
});
/** Fresh start: withdraw every warning the bot issued or drafted itself. 200 { revoked, dismissed }. */
ladderRouter.post("/warns/revoke-all", json, async (req, res) => {
    const parsed = revokeAllSchema.safeParse(req.body ?? {});
    if (!parsed.success)
        return invalid(res, parsed.error);
    const r = await revokeAllWarnings(env.DISCORD_GUILD_ID, "EMS fresh start", parsed.data.reason);
    return res.json(r);
});
//# sourceMappingURL=ladder.js.map