import { prisma } from "../core/db.js";
import { org } from "../config/loader.js";
import { env } from "../config/env.js";
import { shiftDayKey, tzDateKey, tzDayStartUtc } from "../lib/time.js";
import { buildCalendars, dayTargets } from "./calendar.js";
import { memberWarnings, settledThrough } from "./warnings.js";
import { holidayMap } from "./holidays.js";
import { leaveDays } from "./manualLeave.js";
import { autoWarnOff, getAutoWarn } from "./autoWarn.js";
import { fetchEmsRecord, type EmsRecord, type EmsTask, type EmsExcuse } from "./emsRecord.js";
import type { ReportPeriod } from "./reportPdf.js";
import {
  attendanceTotals,
  dayRow,
  firstSessionOf,
  fmtDayKey,
  fmtInstant,
  hm,
  isIssued,
  leaveRow,
  meetingRow,
  meetingTotals,
  recordDigest,
  reportIdOf,
  summaryOf,
  terminationRow,
  warningRow,
  type DayRow,
  type EmsWarning,
  type LeaveRow,
  type MeetingRow,
  type MeetingTotals,
  type Summary,
  type TerminationRow,
  type WarningRow,
  type AttendanceTotals,
} from "../lib/conductRecord.js";

/**
 * The per-intern conduct and attendance record behind /member/:id/record in the
 * web UI: one intern's own data only, for staff (HR token), built to be shared
 * with the intern in a dispute. Every row carries the id or day of the record
 * it comes from; facts DIS does not hold are named as missing, not guessed.
 */

export interface ExplanationRow {
  ref: string;
  day: string;
  kind: string;
  text: string;
  submittedAt: string;
  decision: string;
}

const STRIKE_KIND: Record<string, string> = {
  absent: "Absent",
  no_plan_eod: "No plan / EOD",
  meeting_noshow: "Missed a mandatory meeting",
  late_clockin: "Late clock-in",
  not_in_vc: "Not in the assigned voice channel",
  short_hours: "Short hours in voice",
  low_quality: "Low-quality plan / EOD",
  meeting_left_early: "Left a meeting early",
};

function explanationRow(x: EmsExcuse): ExplanationRow {
  const decision =
    x.status === "accepted" || x.status === "approved"
      ? "Accepted; the strike was excused"
      : x.status === "rejected"
        ? "Not accepted"
        : x.status === "pending" || !x.status
          ? "Awaiting a decision"
          : x.status;
  return {
    ref: `EMS strike ${x.id}`,
    day: fmtDayKey(x.day),
    kind: STRIKE_KIND[x.kind] ?? x.kind,
    text: x.text,
    submittedAt: x.at ? fmtInstant(new Date(x.at)) : "Not recorded",
    decision: x.strikeStatus === "voided" ? `${decision} (strike voided)` : decision,
  };
}

export interface DeadlineRow {
  ref: string;
  title: string;
  kind: string | null;
  due: string;
  submitted: string;
  extension: string;
  status: string;
  missed: boolean;
}

export interface ConductRecord {
  reportId: string;
  digest: string;
  generatedAt: string;
  generatedAtIso: string;
  generatedBy: string;
  requestedBy: string;
  timezone: string;
  period: { from: string; to: string; label: string; fromLabel: string; toLabel: string; settledThrough: string; endedNote: string | null };
  intern: {
    name: string;
    discordId: string;
    discordTag: string | null;
    emsId: string | null;
    batch: string | null;
    project: string | null;
    module: number | null;
    pod: number | null;
    joinedServer: string;
    registered: string;
    trackedFrom: string;
    status: string;
  };
  summary: Summary & {
    standing: number;
    strikeLimit: number;
    totals: AttendanceTotals;
    governedBy: "EMS strictness ladder" | "DIS enforcement";
  };
  warnings: { rows: WarningRow[]; draftsExcluded: number; emsOnly: EmsWarning[]; explanations: ExplanationRow[] | null };
  deadlines: { available: boolean; note: string; rows: DeadlineRow[] };
  days: DayRow[];
  leave: LeaveRow[];
  meetings: { rows: MeetingRow[]; totals: MeetingTotals };
  holidays: { day: string; name: string }[];
  terminations: TerminationRow[];
  former: { at: string; reason: string | null } | null;
  policy: {
    attendance: { label: string; value: string; source: string }[];
    enforcement: { label: string; value: string; source: string }[];
    ladder: { available: boolean; rules: string[]; note: string };
    recording: string[];
  };
  ems: { available: boolean; note: string; fetchedAt: string | null };
}

function localTimeOn(day: string, hhmm: string): Date {
  const [h, m] = hhmm.split(":").map(Number);
  return new Date(tzDayStartUtc(day).getTime() + ((h ?? 0) * 60 + (m ?? 0)) * 60_000);
}

/**
 * One task against its deadline. Missed = the lead recorded "not completed" at the deadline, or a recorded
 * submission came after the (extended) deadline, or the deadline passed with the task neither completed nor submitted.
 */
export function deadlineRow(t: EmsTask, now: Date): DeadlineRow {
  const due = new Date(t.extendedTo ?? t.dueAt);
  const submitted = t.submittedAt ? new Date(t.submittedAt) : null;
  const done = t.status === "completed" || t.outcome === "received";
  const missed =
    t.outcome === "not_completed" || (submitted ? submitted > due : !done && now > due);
  const outcomeText =
    t.outcome === "received"
      ? `Work received at the deadline (recorded ${t.outcomeAt ? fmtInstant(new Date(t.outcomeAt)) : "time not recorded"})`
      : t.outcome === "not_completed"
        ? `Recorded as not completed at the deadline${t.outcomeAt ? ` (${fmtInstant(new Date(t.outcomeAt))})` : ""}${t.outcomeNote ? `: ${t.outcomeNote}` : ""}`
        : null;
  return {
    ref: `EMS task ${t.id}`,
    title: t.title,
    kind: t.kind ?? null,
    due: fmtInstant(new Date(t.dueAt)),
    submitted: submitted
      ? `${fmtInstant(submitted)}${submitted > due ? ", after the deadline" : ""}`
      : done
        ? "Completed; no submission time recorded"
        : now > due
          ? "Not submitted"
          : "Not yet due",
    extension: t.extendedTo ? `Extended to ${fmtInstant(new Date(t.extendedTo))}${t.extensionReason ? `: ${t.extensionReason}` : ""}` : "No extension recorded",
    status: outcomeText ?? `Task status in EMS: ${t.status}`,
    missed,
  };
}

export async function buildConductRecord(
  guildId: string,
  userId: string,
  period: ReportPeriod,
  requestedBy: string,
  opts: { now?: Date; ems?: (discordId: string, from: string, to: string) => Promise<EmsRecord> } = {}
): Promise<ConductRecord> {
  const now = opts.now ?? new Date();
  const today = tzDateKey(now);
  const from = period.from;
  const p = org.attendancePolicy;
  const e = org.enforcement;

  const [member, terminations] = await Promise.all([
    prisma.member.findUnique({ where: { id: userId } }),
    prisma.termination.findMany({ where: { guildId, userId }, orderBy: { createdAt: "desc" } }),
  ]);
  if (!member || member.guildId !== guildId) throw new Error("Member not found.");
  // After the internship ended there is nothing to judge: the record stops on that day
  // (the earliest termination, else the day the intern was marked former).
  const endedAt = terminations.length ? terminations[terminations.length - 1]!.createdAt : member.status === "former" ? member.formerAt : null;
  const endedDay = endedAt ? tzDateKey(endedAt) : null;
  let to = period.to > today ? today : period.to;
  if (endedDay && endedDay < to) to = endedDay < from ? from : endedDay;
  const settledNow = settledThrough(now);
  const settled = settledNow < to ? settledNow : to;

  const rangeStart = tzDayStartUtc(from);
  const rangeEnd = tzDayStartUtc(shiftDayKey(to, 1));
  const [calendar, sessions, credits, leaves, holidays, warns, warnRows, autoWarn, ems, meetingRows] = await Promise.all([
    buildCalendars(guildId, { userId }, from, to).then((c) => c[0] ?? null),
    prisma.voiceSession.findMany({
      where: { guildId, userId, joinedAt: { lt: rangeEnd }, OR: [{ leftAt: null }, { leftAt: { gt: new Date(rangeStart.getTime() - 86400_000) } }] },
      select: { id: true, joinedAt: true, leftAt: true },
      orderBy: { joinedAt: "asc" },
    }),
    prisma.downtimeCredit
      .findMany({ where: { guildId, userId, day: { gte: from, lte: to }, window: { deleted: false } }, select: { windowId: true, day: true, seconds: true } })
      .catch(() => [] as { windowId: number; day: string; seconds: number }[]),
    prisma.leaveRequest.findMany({
      where: { guildId, userId, startAt: { lt: rangeEnd }, endAt: { gt: rangeStart } },
      orderBy: { startAt: "asc" },
    }),
    holidayMap(guildId),
    memberWarnings(guildId, userId),
    prisma.warn.findMany({ where: { guildId, userId }, select: { id: true, externalUid: true, dmChannelId: true, dmMessageId: true } }),
    getAutoWarn(),
    (opts.ems ?? fetchEmsRecord)(userId, from, to),
    // Meetings the tracker recorded for this intern; cancelled meetings carry no attendance verdict.
    prisma.meetingAttendance.findMany({
      where: { userId, scheduledStart: { gte: rangeStart, lt: rangeEnd }, meeting: { guildId, status: { not: "cancelled" } } },
      orderBy: { scheduledStart: "asc" },
      select: {
        id: true,
        meetingId: true,
        status: true,
        actualJoinAt: true,
        minutesLate: true,
        secondsAttended: true,
        leaveStatus: true,
        meeting: { select: { title: true, startAt: true, durationMin: true, mandatory: true, source: true } },
      },
    }),
  ]);
  if (!calendar) throw new Error("Member not found.");

  // ---------------------------------------------------------------- days
  const creditBy = new Map<string, { seconds: number; windows: number[] }>();
  for (const c of credits) {
    const cur = creditBy.get(c.day) ?? { seconds: 0, windows: [] };
    cur.seconds += c.seconds;
    cur.windows.push(c.windowId);
    creditBy.set(c.day, cur);
  }
  const approved = leaves.filter((l) => l.status === "approved");
  const leaveOn = new Map<string, number>();
  for (const l of approved) for (const d of leaveDays(l)) if (!leaveOn.has(d)) leaveOn.set(d, l.id);
  const emsClock = new Map((ems.available ? ems.clock ?? [] : []).map((c) => [c.day, c]));

  const days: DayRow[] = calendar.days
    .filter((d) => d.day >= from && d.day <= to)
    .map((d) => {
      const t = dayTargets(d);
      const extra = d.loginExtraSec ?? 0;
      const cutoffAt = new Date(localTimeOn(d.day, t.loginBy).getTime() + extra * 1000);
      const credit = creditBy.get(d.day);
      const clk = emsClock.get(d.day);
      return dayRow(
        {
          day: d.day,
          status: d.status,
          seconds: d.seconds,
          firstJoinAt: d.firstJoinAt,
          onTime: d.onTime,
          cutoffAt,
          baseLoginBy: t.loginBy,
          requiredSeconds: t.requiredSeconds,
          loginExtraSec: extra,
          halfDay: d.halfDay ?? null,
        },
        {
          settled: d.day <= settled,
          creditSeconds: credit?.seconds ?? 0,
          creditWindowIds: credit?.windows ?? [],
          session: firstSessionOf(d.firstJoinAt, tzDayStartUtc(d.day), sessions),
          holidayName: holidays.get(d.day) ?? null,
          leaveId: leaveOn.get(d.day) ?? null,
          ems: clk ? { clockIn: clk.clockIn ?? null, clockOut: clk.clockOut ?? null, seconds: clk.seconds ?? null, lateByMinutes: clk.late ? clk.lateByMinutes ?? null : null } : null,
        }
      );
    });
  const byDay = new Map(days.map((d) => [d.day, d]));
  const dayText = (day: string): string | null => {
    const r = byDay.get(day);
    if (!r) return null;
    const base = `Attendance ${day}: ${hm(r.seconds)} recorded against ${hm(r.requiredSeconds)} required`;
    const join = r.firstJoinClock
      ? `; first login ${r.firstJoinClock} IST${r.firstSessionId ? ` (VoiceSession #${r.firstSessionId})` : ""}, cutoff ${r.cutoffClock} IST`
      : "; no voice login recorded";
    return `${base}${join}.`;
  };

  // ------------------------------------------------------------ warnings
  const policyRule = { loginBy: p.loginBy, minHours: p.minHours, consecutiveShortDays: e.consecutiveShortDays };
  const dmBy = new Map(warnRows.map((w) => [w.id, w]));
  const emsWarnings = ems.available ? ems.warnings : [];
  const emsByUid = new Map(emsWarnings.filter((w) => w.disUid).map((w) => [w.disUid!, w]));
  const issued = [...warns.warnings].reverse().filter((w) => isIssued(w.status));
  const inPeriod = (at: Date) => {
    const d = tzDateKey(at);
    return d >= from && d <= to;
  };
  const rows = issued
    .filter((w) => inPeriod(w.sentAt ?? w.createdAt) || w.days.some((d) => d >= from && d <= to))
    .map((w) => {
      const x = dmBy.get(w.id);
      return warningRow(
        { ...w, externalUid: x?.externalUid ?? null, dmChannelId: x?.dmChannelId ?? null, dmMessageId: x?.dmMessageId ?? null },
        policyRule,
        dayText,
        x?.externalUid ? emsByUid.get(x.externalUid) ?? null : null,
        now,
        { emsAvailable: ems.available, emsExplanations: ems.available ? ems.excuses?.length ?? 0 : 0 }
      );
    });
  const mirrored = new Set(warnRows.map((w) => w.externalUid).filter(Boolean));
  const emsOnly = emsWarnings.filter((w) => !w.disUid || !mirrored.has(w.disUid));

  // --------------------------------------------------------------- leave
  const botId = env.DISCORD_CLIENT_ID ?? null;
  const leave = leaves.map((l) => leaveRow(l, leaveDays(l), botId));

  const meetingList = meetingRows.map((m) =>
    meetingRow({
      attendanceId: m.id,
      meetingId: m.meetingId,
      title: m.meeting.title,
      startAt: m.meeting.startAt,
      durationMin: m.meeting.durationMin,
      mandatory: m.meeting.mandatory,
      source: m.meeting.source,
      status: m.status,
      actualJoinAt: m.actualJoinAt,
      minutesLate: m.minutesLate,
      secondsAttended: m.secondsAttended,
      leaveStatus: m.leaveStatus,
    })
  );
  const meetings = { rows: meetingList, totals: meetingTotals(meetingList) };

  // ------------------------------------------------------------ summary
  const totals = attendanceTotals(days);
  const terms = terminations.map(terminationRow);
  const emsLadder = autoWarnOff(autoWarn, member.project, org.projects);
  const summary = summaryOf({
    memberStatus: member.status,
    formerAt: member.formerAt,
    formerReason: member.formerReason,
    terminations: terms,
    standing: warns.strikes,
    strikeLimit: warns.strikeLimit,
    emsLadder,
    enforcementMode: e.mode,
    totals,
    generatedAt: now,
    meetings: meetings.totals,
  });

  // ----------------------------------------------------------- deadlines
  const deadlines = ems.available && ems.tasks
    ? {
        available: true,
        note: `Task deadlines as held in EMS, fetched ${fmtInstant(ems.fetchedAt)}.`,
        rows: ems.tasks.filter((t) => {
          const d = tzDateKey(new Date(t.dueAt));
          return d >= from && d <= to;
        }).map((t) => deadlineRow(t, now)),
      }
    : {
        available: false,
        note: ems.available
          ? "EMS did not include task deadlines in its answer."
          : `Task deadlines (EMS tasks and the research task) are held in EMS, not DIS. ${ems.reason}`,
        rows: [],
      };

  const holidayRows = [...holidays.entries()].filter(([d]) => d >= from && d <= to).sort().map(([day, name]) => ({ day, name }));
  const generatedAt = fmtInstant(now);
  const reportId = reportIdOf(userId, from, to, now);
  const intern = {
    name: member.fullName ?? member.displayName ?? member.tag ?? member.id,
    discordId: member.id,
    discordTag: member.tag,
    emsId: ems.available ? ems.employeeId : null,
    batch: member.batch,
    project: member.project,
    module: member.module,
    pod: member.pod,
    joinedServer: fmtInstant(member.joinedAt),
    registered: member.registrationDate ? fmtInstant(member.registrationDate) : "Not recorded",
    trackedFrom: fmtDayKey(calendar.trackedFrom),
    status: summary.status,
  };

  const policy: ConductRecord["policy"] = {
    attendance: [
      { label: "Working days", value: p.workdays.map((d) => ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"][d - 1]).join(", ") + ", excluding public holidays and approved leave", source: "attendancePolicy.workdays" },
      { label: "Working window", value: `${p.windowStart} to ${p.windowEnd} IST`, source: "attendancePolicy.windowStart / windowEnd" },
      { label: "First login by", value: `${p.loginBy} IST, moved later on a day with a recorded outage (downtime credit)`, source: "attendancePolicy.loginBy" },
      { label: "Required hours", value: `${p.minHours} hours per working day (3 hours less on an approved half-day leave)`, source: "attendancePolicy.minHours" },
      { label: "Tracking began", value: p.trackingStartsOn ? fmtDayKey(p.trackingStartsOn) : "Not set", source: "attendancePolicy.trackingStartsOn" },
    ],
    enforcement: [
      { label: "Governing system for this intern", value: emsLadder ? "EMS strictness ladder (DIS automatic warnings off for the project)" : "DIS enforcement", source: "auto-warn switch (set by EMS)" },
      { label: "Warning limit", value: `${e.strikeLimit} standing warnings`, source: "enforcement.strikeLimit" },
      { label: "Acknowledgement window", value: `${e.ackHours} hours from sending`, source: "enforcement.ackHours" },
      { label: "Short-day rule", value: `${e.consecutiveShortDays} consecutive working days below the required hours produce one warning`, source: "enforcement.consecutiveShortDays" },
      { label: "Mode", value: e.mode === "strict" ? "strict (warnings sent and termination applied automatically)" : "review (warnings drafted for HR to send)", source: "enforcement.mode" },
      { label: "Enforcement start", value: e.startsOn ? fmtDayKey(e.startsOn) : "Not set", source: "enforcement.startsOn" },
    ],
    ladder: ems.available && ems.ladderRules?.length
      ? { available: true, rules: ems.ladderRules, note: `As configured in EMS, fetched ${fmtInstant(ems.fetchedAt)}.` }
      : {
          available: false,
          rules: [],
          note: ems.available ? "EMS did not include its ladder rules in its answer." : `The EMS strictness ladder rules are held in EMS. ${ems.reason}`,
        },
    recording: [
      "Voice presence: the DIS bot records every join and leave of the intern's voice connection on the CyArt Discord server (VoiceSession). Time is credited to the India calendar day on which it falls (Attendance); a session across midnight is split between the two days.",
      "First login: the earliest voice join of the day. A session carried over midnight counts as present from 00:00.",
      "Downtime credit: when the CyArt systems were unreachable (DowntimeWindow), interns are credited the working time lost (DowntimeCredit) and the first-login cutoff moves later by the outage plus a grace period.",
      "Day verdict: a working day is Completed when the first login is on time and the hours are met, Partial when present but late or short, Absent with no presence. Leave, public holidays and non-working days are not judged.",
      "Warnings: every warning is a Warn record; its delivery and acknowledgement times are stored on it. HR notes on a warning are WarnNote records written by staff, not by the intern.",
      "Leave: every request is a LeaveRequest record with the reason as submitted; its decision, decision time and decider are stored on it.",
      "All times are India Standard Time. Days still in progress are shown but not judged.",
    ],
  };

  const data = {
    period: { from, to },
    intern: { ...intern, joinedServer: member.joinedAt.toISOString() },
    days,
    warnings: rows,
    leave,
    meetings: meetingList,
    terminations: terms,
    deadlines: deadlines.rows,
  };
  return {
    reportId,
    digest: recordDigest(data),
    generatedAt,
    generatedAtIso: now.toISOString(),
    generatedBy: "CyArt DIS (automated record)",
    requestedBy,
    timezone: "IST (Asia/Kolkata)",
    period: {
      from,
      to,
      label: period.label,
      fromLabel: fmtDayKey(from),
      toLabel: fmtDayKey(to),
      settledThrough: settled,
      endedNote: endedDay && endedDay <= to && to !== (period.to > today ? today : period.to)
        ? `The record ends on ${fmtDayKey(to)}, the day the internship ended; later days are not judged.`
        : null,
    },
    intern,
    summary: { ...summary, standing: warns.strikes, strikeLimit: warns.strikeLimit, totals, governedBy: emsLadder ? "EMS strictness ladder" : "DIS enforcement" },
    warnings: {
      rows,
      draftsExcluded: warns.warnings.filter((w) => !isIssued(w.status)).length,
      emsOnly,
      explanations: ems.available && ems.excuses ? ems.excuses.map(explanationRow) : null,
    },
    deadlines,
    days,
    leave,
    meetings,
    holidays: holidayRows,
    terminations: terms,
    former: member.status === "former" ? { at: fmtInstant(member.formerAt), reason: member.formerReason } : null,
    policy,
    ems: ems.available
      ? { available: true, note: `EMS records fetched ${fmtInstant(ems.fetchedAt)}${ems.dropped ? `; ${ems.dropped} item(s) EMS sent did not match the expected format and are not shown` : ""}.`, fetchedAt: ems.fetchedAt.toISOString() }
      : { available: false, note: ems.reason, fetchedAt: null },
  };
}
