import { prisma } from "../../core/db.js";
import { logger } from "../../core/logger.js";
import { org } from "../../config/loader.js";
import { holidayMap } from "../holidays.js";
import { formatInTz, shiftDayKey, tzDateKey, tzDayStartUtc } from "../../lib/time.js";
import { loginExtensionSeconds, memberCredit, mergeSpans, subtractSpans, workParts, type LeaveRow, type Span } from "../../lib/downtimeMath.js";

export class DowntimeInputError extends Error {}

export type WindowSource = "auto-boot" | "auto-gateway" | "manual" | "backfill";
export interface CreditRow { userId: string; day: string; seconds: number }

const policy = () => org.attendancePolicy;
const MAX_DAY_SECONDS = 24 * 3600;

/**
 * What a window is worth to each intern (no writes). With `excludeWindowId`, time
 * that another live window with a lower id already covers is left out, so two
 * overlapping windows never credit the same minutes twice.
 */
export async function computeCredits(guildId: string, w: Span, excludeWindowId?: number): Promise<CreditRow[]> {
  let pieces: Span[] = [w];
  if (excludeWindowId !== undefined) {
    const others = await prisma.downtimeWindow.findMany({
      where: { guildId, deleted: false, id: { lt: excludeWindowId }, startAt: { lt: new Date(w.end) }, endAt: { gt: new Date(w.start) } },
      select: { startAt: true, endAt: true },
    });
    pieces = subtractSpans([w], others.map((o) => ({ start: o.startAt.getTime(), end: o.endAt!.getTime() })));
  }
  const holidays = new Set((await holidayMap(guildId)).keys());
  const parts = pieces.flatMap((piece) => workParts(piece, policy(), holidays));
  if (!parts.length) return [];
  const from = new Date(Math.min(...parts.map((p) => p.span.start)));
  const to = new Date(Math.max(...parts.map((p) => p.span.end)));
  const [members, sessions, leaves] = await Promise.all([
    prisma.member.findMany({ where: { guildId, status: { not: "former" }, joinedAt: { lt: new Date(w.end) } }, select: { id: true } }),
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
    // An open session counts up to now: the attendance sweep will credit it, and counting
    // only to its checkpoint would credit the same minutes twice.
    const end = (s.leftAt ?? new Date()).getTime();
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
  return serial(id, () => applyWindowNow(id));
}

function serial<T>(id: number, fn: () => Promise<T>): Promise<T> {
  const prev = chains.get(id) ?? Promise.resolve();
  const run = prev.catch(() => undefined).then(fn);
  chains.set(id, run);
  const clean = () => { if (chains.get(id) === run) chains.delete(id); };
  run.then(clean, clean);
  return run;
}

/**
 * Take a window's credit back out of Attendance. With `markDeleted` the window is
 * flagged deleted in the same transaction, so a crash cannot leave a deleted
 * window that still holds credit.
 */
export function removeWindowCredit(id: number, opts: { markDeleted?: boolean; by?: string } = {}): Promise<void> {
  return serial(id, async () => {
    await prisma.$transaction(
      async (tx) => {
        if (opts.markDeleted) await tx.downtimeWindow.update({ where: { id }, data: { deleted: true, updatedBy: opts.by ?? "system" } });
        await subtractLedger(tx, id);
      },
      { timeout: 60_000, maxWait: 20_000 }
    );
  });
}

async function applyWindowNow(id: number): Promise<{ interns: number; seconds: number }> {
  const w = await prisma.downtimeWindow.findUnique({ where: { id } });
  if (!w) return { interns: 0, seconds: 0 };
  const rows = !w.deleted && w.endAt ? await computeCredits(w.guildId, { start: w.startAt.getTime(), end: w.endAt.getTime() }, id) : [];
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
 * Store an outage. Auto windows that overlap or touch (±1 min) any live window,
 * whatever its source, extend it instead of adding a second one (a manual or
 * backfill window is preferred, and keeps its source). Applies credit.
 */
export async function recordWindow(guildId: string, w: Span, source: WindowSource, note?: string, by = "system"): Promise<number> {
  const slack = 60_000;
  const near = source.startsWith("auto")
    ? await prisma.downtimeWindow.findMany({
        where: {
          guildId, deleted: false,
          startAt: { lte: new Date(w.end + slack) },
          OR: [{ endAt: null }, { endAt: { gte: new Date(w.start - slack) } }],
        },
        select: { id: true, startAt: true, endAt: true, source: true },
        orderBy: { id: "asc" },
      })
    : [];
  let id: number;
  if (near.length) {
    const spans = mergeSpans([w, ...near.map((n) => ({ start: n.startAt.getTime(), end: (n.endAt ?? n.startAt).getTime() }))]);
    const all = { start: Math.min(...spans.map((s) => s.start)), end: Math.max(...spans.map((s) => s.end)) };
    const target = near.find((n) => !n.source.startsWith("auto")) ?? near[0]!;
    id = target.id;
    // Remove the others first (deleted + credit back out, atomically), then grow the kept one.
    for (const extra of near.filter((n) => n.id !== id)) await removeWindowCredit(extra.id, { markDeleted: true, by });
    await prisma.downtimeWindow.update({ where: { id }, data: { startAt: new Date(all.start), endAt: new Date(all.end), updatedBy: by } });
  } else {
    id = (await prisma.downtimeWindow.create({
      data: { guildId, startAt: new Date(w.start), endAt: new Date(w.end), source, note: note ?? null, createdBy: by, updatedBy: by },
    })).id;
  }
  await applyWindow(id);
  return id;
}

/** A live window (any source) that overlaps `w`, other than `exceptId`. */
export async function findOverlappingWindow(guildId: string, w: Span, exceptId?: number) {
  return prisma.downtimeWindow.findFirst({
    where: {
      guildId, deleted: false,
      ...(exceptId !== undefined ? { id: { not: exceptId } } : {}),
      startAt: { lt: new Date(w.end) }, endAt: { gt: new Date(w.start) },
    },
    orderBy: { startAt: "asc" },
  });
}

/** Re-apply live windows with a higher id that overlap `spans` (their credit depends on lower windows). */
async function reapplyHigherOverlapping(guildId: string, spans: Span[], afterId: number): Promise<void> {
  const ws = await prisma.downtimeWindow.findMany({
    where: { guildId, deleted: false, id: { gt: afterId }, OR: spans.map((s) => ({ startAt: { lt: new Date(s.end) }, endAt: { gt: new Date(s.start) } })) },
    select: { id: true },
  });
  for (const w of ws) await applyWindow(w.id);
}

/** Re-apply windows of the last `days` local days (late leave approvals / late session reconcile). */
export async function reapplyRecent(guildId: string, days: number): Promise<number> {
  const since = tzDayStartUtc(shiftDayKey(tzDateKey(new Date()), -days));
  // Deleted windows that still hold credit rows are cleaned up too.
  const ws = await prisma.downtimeWindow.findMany({
    where: { guildId, endAt: { gte: since }, OR: [{ deleted: false }, { deleted: true, credits: { some: {} } }] },
    select: { id: true },
  });
  for (const w of ws) await applyWindow(w.id);
  return ws.length;
}

/** Per local day, how many seconds the join cutoff moves (only days with an outage appear). Never throws. */
export async function loginExtensions(guildId: string, days: string[]): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (!days.length) return out;
  try {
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
  } catch (err) {
    logger.warn({ err }, "Could not read downtime windows; join cutoffs are not moved");
    out.clear();
  }
  return out;
}

/**
 * "userId|day" for every intern-day that got downtime credit in [fromDay, toDay].
 * A working day with credit but no voice join is "partial", not "missing". Never throws.
 */
export async function creditedDays(guildId: string, userIds: string[], fromDay: string, toDay: string): Promise<Set<string>> {
  const out = new Set<string>();
  if (!userIds.length) return out;
  try {
    const rows = await prisma.downtimeCredit.findMany({
      where: { guildId, userId: { in: userIds }, day: { gte: fromDay, lte: toDay }, seconds: { gt: 0 } },
      select: { userId: true, day: true },
    });
    for (const r of rows) out.add(`${r.userId}|${r.day}`);
  } catch (err) {
    logger.warn({ err }, "Could not read downtime credit; days without a join stay as they are");
    out.clear();
  }
  return out;
}

/** HR input â†’ span, or a DowntimeInputError (shown as 400). */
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
  const sums = await prisma.downtimeCredit.groupBy({ by: ["windowId", "userId"], where: { windowId: { in: ws.map((w) => w.id) } }, _sum: { seconds: true } });
  const sumBy = new Map<number, { interns: Set<string>; seconds: number }>();
  for (const s of sums) {
    const e = sumBy.get(s.windowId) ?? { interns: new Set<string>(), seconds: 0 };
    e.interns.add(s.userId);
    e.seconds += s._sum.seconds ?? 0;
    sumBy.set(s.windowId, e);
  }
  return ws.map((w) => {
    const span = w.endAt ? { start: w.startAt.getTime(), end: w.endAt.getTime() } : null;
    const inWindow = span ? workParts(span, policy(), new Set()).reduce((n, p) => n + (p.span.end - p.span.start) / 1000, 0) : 0;
    return {
      id: w.id, startAt: w.startAt, endAt: w.endAt, source: w.source, note: w.note,
      seconds: span ? Math.round((span.end - span.start) / 1000) : null,
      inWindowSeconds: Math.round(inWindow),
      interns: sumBy.get(w.id)?.interns.size ?? 0,
      creditedSeconds: sumBy.get(w.id)?.seconds ?? 0,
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
  const note = typeof body.note === "string" ? body.note.slice(0, 500) : undefined;
  const editing = body.id !== undefined && body.id !== null;
  let id: number;
  let old: Span | null = null;
  if (editing) {
    id = Number(body.id);
    checkId(id);
    const w = await prisma.downtimeWindow.findUnique({ where: { id } });
    if (!w || w.guildId !== guildId || w.deleted) throw new DowntimeInputError("That window no longer exists.");
    old = { start: w.startAt.getTime(), end: (w.endAt ?? w.startAt).getTime() };
  }
  const clash = await findOverlappingWindow(guildId, span, editing ? id! : undefined);
  if (clash) throw new DowntimeInputError(`Overlaps the window from ${formatInTz(clash.startAt)}; edit that one instead.`);
  if (editing) {
    // An HR edit makes it HR's window: auto detection must not treat it as its own any more.
    await prisma.downtimeWindow.update({
      where: { id: id! },
      data: { startAt: new Date(span.start), endAt: new Date(span.end), source: "manual", updatedBy: hr, ...(note !== undefined ? { note } : {}) },
    });
  } else {
    id = (await prisma.downtimeWindow.create({ data: { guildId, startAt: new Date(span.start), endAt: new Date(span.end), source: "manual", note: note ?? null, createdBy: hr, updatedBy: hr } })).id;
  }
  const out = await applyWindow(id!);
  await reapplyHigherOverlapping(guildId, old ? [old, span] : [span], id!);
  logger.info({ window: id!, hr, ...out }, "Downtime window saved from dashboard");
  return { id: id!, ...out };
}

export async function deleteWindow(guildId: string, id: number, hr: string) {
  checkId(id);
  const w = await prisma.downtimeWindow.findUnique({ where: { id } });
  if (!w || w.guildId !== guildId) throw new DowntimeInputError("That window no longer exists.");
  if ((w.endAt ?? w.startAt).getTime() < Date.now() - 30 * 86400_000) throw new DowntimeInputError("Only the last 30 days can be changed.");
  await removeWindowCredit(id, { markDeleted: true, by: hr });
  await reapplyHigherOverlapping(guildId, [{ start: w.startAt.getTime(), end: (w.endAt ?? w.startAt).getTime() }], id);
  logger.info({ window: id, hr }, "Downtime window deleted from dashboard");
  return { ok: true };
}
