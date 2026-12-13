import express from "express";
import { z } from "zod";
import { logger } from "../../core/logger.js";
import { ackTeamWarning, deliverTeamWarning, expireTeamWarning, notifyReporter, remindTeamWarning, TeamReportError } from "../../services/teamReports.js";
/**
 * Team-report warnings for EMS (api services/teamReports.js), behind the v1 Bearer guard. EMS decides; the bot acts:
 *   POST /team-warns                 deliver the warning with an Acknowledge button
 *                                    200 { delivered, via, warnId, deliveredAt, ackDueAt, reason? }
 *   POST /team-warns/:uid/expire     deadline passed: 200 { status: "expired" | "acknowledged" | <other>, acknowledgedAt? }
 *   POST /team-warns/:uid/ack        acknowledged on EMS's email page: 200 { status }
 *   POST /team-warns/:uid/remind     the 12-hour reminder (DM or private thread, with the button): 200 { via }; 422 not_deliverable
 *   POST /team-reports/notify        an outcome for the reporter: 200 { via: "ticket" | "dm" }; 422 not_deliverable
 * 503 bot_offline (retry later), 404 not_found, 400 invalid.
 */
export const teamReportsRouter = express.Router();
const json = express.json({ limit: "64kb" });
const discordId = z.string().regex(/^\d{15,25}$/, "must be a Discord id");
const uidSchema = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, "must be a UUID");
const deliverSchema = z.object({
    uid: uidSchema,
    discordUserId: discordId,
    title: z.string().trim().min(1).max(250),
    body: z.string().trim().min(1).max(4000),
    reason: z.string().trim().min(1).max(1500),
    ackHours: z.number().positive().max(168),
});
const ackSchema = z.object({ at: z.string().datetime().optional() });
const notifySchema = z.object({ channelId: discordId.nullable().optional(), reporterDiscordId: discordId, content: z.string().trim().min(1).max(1900) });
const fail = (res, status, error, message, extra = {}) => res.status(status).json({ error, message, ...extra });
const invalid = (res, err) => fail(res, 400, "invalid", "Request body is invalid.", { issues: err.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`) });
const STATUS = { bot_offline: 503, not_found: 404, not_deliverable: 422 };
async function run(res, fn) {
    try {
        res.json(await fn());
    }
    catch (err) {
        if (err instanceof TeamReportError)
            return void fail(res, STATUS[err.code], err.code, err.message);
        logger.error({ err }, "Team report endpoint failed");
        fail(res, 500, "error", "Something went wrong.");
    }
}
teamReportsRouter.post("/team-warns", json, async (req, res) => {
    const p = deliverSchema.safeParse(req.body ?? {});
    if (!p.success)
        return invalid(res, p.error);
    await run(res, () => deliverTeamWarning(p.data));
});
teamReportsRouter.post("/team-warns/:uid/expire", json, async (req, res) => {
    const uid = uidSchema.safeParse(req.params.uid);
    if (!uid.success)
        return fail(res, 400, "invalid", "uid must be a UUID.");
    await run(res, () => expireTeamWarning(uid.data));
});
teamReportsRouter.post("/team-warns/:uid/ack", json, async (req, res) => {
    const uid = uidSchema.safeParse(req.params.uid);
    if (!uid.success)
        return fail(res, 400, "invalid", "uid must be a UUID.");
    const p = ackSchema.safeParse(req.body ?? {});
    if (!p.success)
        return invalid(res, p.error);
    await run(res, () => ackTeamWarning(uid.data, p.data.at ? new Date(p.data.at) : new Date()));
});
const remindSchema = z.object({ content: z.string().trim().min(1).max(1900) });
teamReportsRouter.post("/team-warns/:uid/remind", json, async (req, res) => {
    const uid = uidSchema.safeParse(req.params.uid);
    if (!uid.success)
        return fail(res, 400, "invalid", "uid must be a UUID.");
    const p = remindSchema.safeParse(req.body ?? {});
    if (!p.success)
        return invalid(res, p.error);
    await run(res, () => remindTeamWarning(uid.data, p.data.content));
});
teamReportsRouter.post("/team-reports/notify", json, async (req, res) => {
    const p = notifySchema.safeParse(req.body ?? {});
    if (!p.success)
        return invalid(res, p.error);
    await run(res, () => notifyReporter(p.data));
});
//# sourceMappingURL=teamReports.js.map