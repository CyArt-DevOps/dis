import { prisma } from "../../core/db.js";
import { logger } from "../../core/logger.js";
import { org } from "../../config/loader.js";
import { holidayMap } from "../holidays.js";
import { shiftDayKey, tzDateKey, tzDayStartUtc } from "../../lib/time.js";
import { loginExtensionSeconds, memberCredit, mergeSpans, workParts, type LeaveRow, type Span } from "../../lib/downtimeMath.js";

export class DowntimeInputError extends Error {}

export type WindowSource = "auto-boot" | "auto-gateway" | "manual" | "backfill";
export interface CreditRow { userId: string; day: string; seconds: number }

const policy = () => org.attendancePolicy;
const MAX_DAY_SECONDS = 24 * 3600;

/** What a window is worth to each intern (no writes). */
export async function computeCredits(guildId: string, w: Span): Promise<CreditRow[]> {
  const parts = workParts(w, policy(), new Set((await holidayMap(guildId)).keys()));
  if (!parts.length) return [];
  const from = new Date(Math.min(...parts.map((p) => p.span.start)));
  const to = new Date(Math.max(...parts.map((p) => p.span.end)));
  const [members, sessions, leaves] = await Promise.all([
    prisma.member.findMany({ where: { guildId, status: { not: "former" } }, select: { id: true } }),
    prisma.voiceSession.findMany({
      where: { guildId, joinedAt: { lt: to }, OR: [{ leftAt: null }, { leftAt: { gt: from } }] },
      select: { userId: true, joinedAt: true, leftAt: true, creditedUpTo: true },
    }),
    prisma.leaveRequest.findMany({
      where: { guildId, status: "approved", startAt: { lt: tzDayStartUtc(shiftDayKey(tzDateKey(to), 1)) }, endAt: { gt: tzDayStartUtc(tzDateKey(from)) } },
      select: { userId: true, startAt: true, endAt: true, approvedDays: true, halfDay: true, halfStart: true, halfEnd: true },
    }),
  ]);
  const voiceBy = new Map<string, Span[]>();
  for (const s of sessions) {
    // Same end rule as lib/voiceHours: an open session only counts to its checkpoint.
    const end = (s.leftAt ?? s.creditedUpTo ?? s.joinedAt).getTime();
    if (end <= s.joinedAt.getTime()) continue;
    const list = voiceBy.get(s.userId) ?? [];
    list.push({ start: s.joinedAt.getTime(), end });
    voiceBy.set(s.userId, list);
  }
  const leaveBy = new Map<string, LeaveRow[]>();
  for (const l of leaves) leaveBy.set(l.userId, [...(leaveBy.get(l.userId) ?? []), l]);

  const rows: CreditRow[] = [];
  for (const m of members) {
    for (const [day, seconds] of memberCredit(parts, leaveBy.get(m.id) ?? [], voiceBy.get(m.id) ?? [])) {
      rows.push({ userId: m.id, day, seconds: Math.min(seconds, MAX_DAY_SECONDS) });
    }
  }
  return rows;
}

type Tx = Parameters<Parameters<typeof prisma.$transaction>[0]>[0];

async function subtractLedger(tx: Tx, windowId: number): Promise<void> {
  await tx.$executeRaw`
    UPDATE Attendance a JOIN DowntimeCredit c
      ON a.guildId = c.guildId AND a.userId = c.userId AND a.day = c.day
    SET a.seconds = GREATEST(0, a.seconds - c.seconds)
    WHERE c.windowId = ${windowId}`;
  await tx.downtimeCredit.deleteMany({ where: { windowId } });
}

const chains = new Map<number, Promise<unknown>>();

/**
 * Recompute one window's credit from scratch. Idempotent. Calls for the same
 * window run one after another (the detector and the HR dashboard share this
 * process); a failure does not block the next call.
 */
export function applyWindow(id: number): Promise<{ interns: number; seconds: number }> {
  const prev = chains.get(id) ?? Promise.resolve();
  const run = prev.catch(() => undefined).then(() => applyWindowNow(id));
  chains.set(id, run);
  const clean = () => { if (chains.get(id) === run) chains.delete(id); };
  run.then(clean, clean);
  return run;
}

async function applyWindowNow(id: number): Promise<{ interns: number; seconds: number }> {
  const w = await prisma.downtimeWindow.findUnique({ where: { id } });
  if (!w) return { interns: 0, seconds: 0 };
  const rows = !w.deleted && w.endAt ? await computeCredits(w.guildId, { start: w.startAt.getTime(), end: w.endAt.getTime() }) : [];
  await prisma.$transaction(
    async (tx) => {
      await subtractLedger(tx, id);
      if (!rows.length) return;
      await tx.downtimeCredit.createMany({ data: rows.map((r) => ({ windowId: id, guildId: w.guildId, ...r })) });
      await tx.$executeRaw`
        INSERT INTO Attendance (guildId, userId, day, seconds)
        SELECT guildId, userId, day, seconds FROM DowntimeCredit WHERE windowId = ${id}
        ON DUPLICATE KEY UPDATE seconds = LEAST(${MAX_DAY_SECONDS}, Attendance.seconds + VALUES(seconds))`;
    },
    { timeout: 60_000, maxWait: 20_000 }
  );
  const out = { interns: new Set(rows.map((r) => r.userId)).size, seconds: rows.reduce((n, r) => n + r.seconds, 0) };
  logger.info({ window: id, ...out }, "Downtime credit applied");
  return out;
}

/**
 * Store an outage. Auto windows that overlap or touch (±1 min) an existing
 * live auto window extend it instead of adding a second one. Applies credit.
 */
export async function recordWindow(guildId: string, w: Span, source: WindowSource, note?: string, by = "system"): Promise<number> {
  const slack = 60_000;
  const near = source.startsWith("auto")
    ? await prisma.downtimeWindow.findMany({
        where: {
          guildId, deleted: false, source: { in: ["auto-boot", "auto-gateway"] },
          startAt: { lte: new Date(w.end + slack) },
          OR: [{ endAt: null }, { endAt: { gte: new Date(w.start - slack) } }],
        },
        select: { id: true, startAt: true, endAt: true, source: true },
      })
    : [];
  let id: number;
  if (near.length) {
    const spans = mergeSpans([w, ...near.map((n) => ({ start: n.startAt.getTime(), end: (n.endAt ?? n.startAt).getTime() }))]);
    const all = { start: Math.min(...spans.map((s) => s.start)), end: Math.max(...spans.map((s) => s.end)) };
    id = near[0]!.id;
    await prisma.downtimeWindow.update({ where: { id }, data: { startAt: new Date(all.start), endAt: new Date(all.end), updatedBy: by } });
    for (const extra of near.slice(1)) {
      await prisma.downtimeWindow.update({ where: { id: extra.id }, data: { deleted: true, updatedBy: by } });
      await applyWindow(extra.id);
    }
  } else {
    id = (await prisma.downtimeWindow.create({
      data: { guildId, startAt: new Date(w.start), endAt: new Date(w.end), source, note: note ?? null, createdBy: by, updatedBy: by },
    })).id;
  }
  await applyWindow(id);
  return id;
}

/** Re-apply windows of the last `days` local days (late leave approvals / late session reconcile). */
export async function reapplyRecent(guildId: string, days: number): Promise<number> {
  const since = tzDayStartUtc(shiftDayKey(tzDateKey(new Date()), -days));
  const ws = await prisma.downtimeWindow.findMany({ where: { guildId, deleted: false, endAt: { gte: since } }, select: { id: true } });
  for (const w of ws) await applyWindow(w.id);
  return ws.length;
}

/** Per local day, how many seconds the join cutoff moves (only days with an outage appear). */
export async function loginExtensions(guildId: string, days: string[]): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (!days.length) return out;
  const sorted = [...days].sort();
  const ws = await prisma.downtimeWindow.findMany({
    where: { guildId, deleted: false, endAt: { not: null, gt: tzDayStartUtc(sorted[0]!) }, startAt: { lt: tzDayStartUtc(shiftDayKey(sorted[sorted.length - 1]!, 1)) } },
    select: { startAt: true, endAt: true },
  });
  if (!ws.length) return out;
  const spans = ws.map((w) => ({ start: w.startAt.getTime(), end: w.endAt!.getTime() }));
  for (const d of days) {
    const s = loginExtensionSeconds(spans, d, policy());
    if (s > 0) out.set(d, s);
  }
  return out;
}

/** HR input → span, or a DowntimeInputError (shown as 400). */
export function validateWindowInput(startIso: unknown, endIso: unknown): Span {
  const start = new Date(String(startIso)).getTime();
  const end = new Date(String(endIso)).getTime();
  if (!Number.isFinite(start) || !Number.isFinite(end)) throw new DowntimeInputError("Start and end must be valid times.");
  if (end <= start) throw new DowntimeInputError("End must be after start.");
  if (end - start > 7 * 86400_000) throw new DowntimeInputError("A window can be at most 7 days.");
  if (start < Date.now() - 30 * 86400_000) throw new DowntimeInputError("Only the last 30 days can be changed.");
  if (end > Date.now() + 60_000) throw new DowntimeInputError("End cannot be in the future.");
  return { start, end };
}

// ----- HR dashboard

export async function listWindows(guildId: string) {
  const ws = await prisma.downtimeWindow.findMany({ where: { guildId, deleted: false }, orderBy: { startAt: "desc" }, take: 200 });
  const sums = await prisma.downtimeCredit.groupBy({ by: ["windowId"], where: { windowId: { in: ws.map((w) => w.id) } }, _sum: { seconds: true }, _count: { userId: true } });
  const sumBy = new Map(sums.map((s) => [s.windowId, s]));
  return ws.map((w) => {
    const span = w.endAt ? { start: w.startAt.getTime(), end: w.endAt.getTime() } : null;
    const inWindow = span ? workParts(span, policy(), new Set()).reduce((n, p) => n + (p.span.end - p.span.start) / 1000, 0) : 0;
    return {
      id: w.id, startAt: w.startAt, endAt: w.endAt, source: w.source, note: w.note,
      seconds: span ? Math.round((span.end - span.start) / 1000) : null,
      inWindowSeconds: Math.round(inWindow),
      interns: sumBy.get(w.id)?._count.userId ?? 0,
      creditedSeconds: sumBy.get(w.id)?._sum.seconds ?? 0,
      updatedBy: w.updatedBy, updatedAt: w.updatedAt,
    };
  });
}

function checkId(id: unknown): asserts id is number {
  if (typeof id !== "number" || !Number.isInteger(id) || id <= 0) throw new DowntimeInputError("A window id is required.");
}

export async function windowDetail(guildId: string, id: number) {
  checkId(id);
  const rows = await prisma.downtimeCredit.findMany({ where: { guildId, windowId: id }, orderBy: [{ day: "asc" }, { seconds: "desc" }] });
  const names = await prisma.member.findMany({ where: { guildId, id: { in: [...new Set(rows.map((r) => r.userId))] } }, select: { id: true, fullName: true, tag: true, project: true } });
  const by = new Map(names.map((n) => [n.id, n]));
  return rows.map((r) => ({ userId: r.userId, name: by.get(r.userId)?.fullName ?? by.get(r.userId)?.tag ?? r.userId, project: by.get(r.userId)?.project ?? null, day: r.day, seconds: r.seconds }));
}

export async function saveWindow(guildId: string, body: { id?: unknown; start?: unknown; end?: unknown; note?: unknown }, hr: string) {
  const span = validateWindowInput(body.start, body.end);
  const note = typeof body.note === "string" ? body.note.slice(0, 500) : null;
  let id: number;
  if (body.id !== undefined && body.id !== null) {
    id = Number(body.id);
    checkId(id);
    const w = await prisma.downtimeWindow.findUnique({ where: { id } });
    if (!w || w.guildId !== guildId || w.deleted) throw new DowntimeInputError("That window no longer exists.");
    await prisma.downtimeWindow.update({ where: { id }, data: { startAt: new Date(span.start), endAt: new Date(span.end), note, updatedBy: hr } });
  } else {
    id = (await prisma.downtimeWindow.create({ data: { guildId, startAt: new Date(span.start), endAt: new Date(span.end), source: "manual", note, createdBy: hr, updatedBy: hr } })).id;
  }
  const out = await applyWindow(id);
  logger.info({ window: id, hr, ...out }, "Downtime window saved from dashboard");
  return { id, ...out };
}

export async function deleteWindow(guildId: string, id: number, hr: string) {
  checkId(id);
  const w = await prisma.downtimeWindow.findUnique({ where: { id } });
  if (!w || w.guildId !== guildId) throw new DowntimeInputError("That window no longer exists.");
  await prisma.downtimeWindow.update({ where: { id }, data: { deleted: true, updatedBy: hr } });
  await applyWindow(id);
  logger.info({ window: id, hr }, "Downtime window deleted from dashboard");
  return { ok: true };
}
