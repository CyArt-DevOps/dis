import express from "express";
import { z } from "zod";
import { logger } from "../../core/logger.js";
import { DeliveryError, threadNotice, threadTeamWarning } from "../../services/warningDelivery.js";

/**
 * Warning delivery ladder, step 2 (EMS api services/warningDelivery.js decides when), behind the v1 Bearer guard:
 *   POST /notices/thread            a warning DM's text in a private thread (with the Acknowledge button for ackUid)
 *                                   200 { via: "thread", channelId }; 422 not_deliverable
 *   POST /team-warns/:uid/thread    a team-report warning in a private thread, with its Acknowledge button
 *                                   200 { status: "sent", via } | { status: "acknowledged", acknowledgedAt } | { status: <closed> }
 * 503 bot_offline (retry later), 404 not_found, 400 invalid.
 */
export const warningDeliveryRouter = express.Router();
const json = express.json({ limit: "64kb" });

const discordId = z.string().regex(/^\d{15,25}$/, "must be a Discord id");
const uidSchema = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, "must be a UUID");
const noticeSchema = z.object({
  discordUserId: discordId,
  content: z.string().trim().min(1).max(4000),
  ackUid: uidSchema.optional(),
  threadName: z.string().trim().min(1).max(90).optional(),
});
const teamSchema = z.object({ title: z.string().trim().min(1).max(250), body: z.string().trim().min(1).max(4000) });

type Res = express.Response;
const fail = (res: Res, status: number, error: string, message: string, extra: Record<string, unknown> = {}) =>
  res.status(status).json({ error, message, ...extra });
const invalid = (res: Res, err: z.ZodError) =>
  fail(res, 400, "invalid", "Request body is invalid.", { issues: err.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`) });
const STATUS = { bot_offline: 503, not_found: 404, not_deliverable: 422 } as const;

async function run(res: Res, fn: () => Promise<unknown>) {
  try {
    res.json(await fn());
  } catch (err) {
    if (err instanceof DeliveryError) return void fail(res, STATUS[err.code], err.code, err.message);
    logger.error({ err }, "Warning delivery endpoint failed");
    fail(res, 500, "error", "Something went wrong.");
  }
}

warningDeliveryRouter.post("/notices/thread", json, async (req, res) => {
  const p = noticeSchema.safeParse(req.body ?? {});
  if (!p.success) return invalid(res, p.error);
  await run(res, () => threadNotice(p.data));
});

warningDeliveryRouter.post("/team-warns/:uid/thread", json, async (req, res) => {
  const uid = uidSchema.safeParse(req.params.uid);
  if (!uid.success) return fail(res, 400, "invalid", "uid must be a UUID.");
  const p = teamSchema.safeParse(req.body ?? {});
  if (!p.success) return invalid(res, p.error);
  await run(res, () => threadTeamWarning(uid.data, p.data));
});
