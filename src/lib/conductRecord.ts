import { createHash } from "node:crypto";

/**
 * Pure parts of the intern conduct and attendance record (the per-intern report
 * in the web UI). No database access: the service (services/conductRecord.ts)
 * loads the rows and hands them here, so every sentence the record prints can
 * be tested.
 *
 * Wording rules: formal, neutral and factual. Every statement names the record
 * it comes from (table + id, or the day key). Nothing is inferred that a record
 * does not hold: where a fact is not recorded, the record says so.
 */

export const TZ_LABEL = "IST (Asia/Kolkata)";

// ------------------------------------------------------------------ formatting

/** "17 Dec 2026, 14:05 IST" for an instant, in India time whatever the server zone is. */
export function fmtInstant(d: Date | null | undefined): string {
  if (!d) return "Not recorded";
  const s = d.toLocaleString("en-GB", {
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
    timeZone: "Asia/Kolkata",
  });
  return `${s} IST`;
}

/** "Thu, 17 Dec 2026" for a YYYY-MM-DD day key. */
export function fmtDayKey(day: string): string {
  return new Date(day + "T00:00:00Z").toLocaleDateString("en-GB", {
    weekday: "short",
    day: "2-digit",
    month: "short",
    year: "numeric",
    timeZone: "UTC",
  });
}

/** "HH:MM" India time of an instant. */
export function istClock(d: Date): string {
  return d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", hour12: false, timeZone: "Asia/Kolkata" });
}

export function hm(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  return `${Math.floor(s / 3600)} h ${String(Math.floor((s % 3600) / 60)).padStart(2, "0")} min`;
}

function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

// --------------------------------------------------------------- daily record

export type DayStatus = "good" | "partial" | "missing" | "leave" | "off" | "holiday" | "untracked" | "future";

export interface DayInput {
  day: string;
  status: DayStatus;
  /** Attendance.seconds: voice time credited to the day, downtime credit included. */
  seconds: number;
  firstJoinAt: Date | null;
  onTime: boolean;
  /** Join cutoff that applied (half-day and outage moves included), as an instant. */
  cutoffAt: Date;
  /** "HH:MM" of the configured cutoff before any outage move (half-day cutoff when one applies). */
  baseLoginBy: string;
  requiredSeconds: number;
  loginExtraSec: number;
  halfDay: { start: string; end: string } | null;
}

export interface DayRow {
  day: string;
  status: DayStatus;
  /** Settled: the day's verdict is final (today only once the window has closed). */
  settled: boolean;
  seconds: number;
  /** Seconds of `seconds` that came from downtime credit (DowntimeCredit rows). */
  creditSeconds: number;
  creditWindowIds: number[];
  voiceSeconds: number;
  requiredSeconds: number;
  firstJoinAt: string | null;
  firstJoinClock: string | null;
  /** VoiceSession that holds the first join; `carried` when it began the day before. */
  firstSessionId: number | null;
  carried: boolean;
  cutoffClock: string;
  baseLoginBy: string;
  loginExtraMin: number;
  onTime: boolean;
  /** Minutes after the cutoff that applied; 0 when on time or no join. */
  minutesLate: number;
  halfDay: { start: string; end: string } | null;
  holidayName: string | null;
  leaveId: number | null;
  /** EMS clock-in/out for the day, when EMS supplied it. */
  ems: { clockIn: string | null; clockOut: string | null; seconds: number | null; lateByMinutes: number | null } | null;
}

export interface SessionRef {
  id: number;
  joinedAt: Date;
  leftAt: Date | null;
}

/** The session the first join came from. A first join at 00:00 is a session carried over midnight. */
export function firstSessionOf(firstJoinAt: Date | null, dayStart: Date, sessions: SessionRef[]): { id: number | null; carried: boolean } {
  if (!firstJoinAt) return { id: null, carried: false };
  const exact = sessions.find((s) => s.joinedAt.getTime() === firstJoinAt.getTime());
  if (exact) return { id: exact.id, carried: false };
  if (firstJoinAt.getTime() === dayStart.getTime()) {
    const over = sessions.find((s) => s.joinedAt < dayStart && (s.leftAt === null || s.leftAt > dayStart));
    if (over) return { id: over.id, carried: true };
  }
  return { id: null, carried: false };
}

export function dayRow(
  d: DayInput,
  extra: {
    settled: boolean;
    creditSeconds: number;
    creditWindowIds: number[];
    session: { id: number | null; carried: boolean };
    holidayName: string | null;
    leaveId: number | null;
    ems: DayRow["ems"];
  }
): DayRow {
  const late = d.firstJoinAt && !d.onTime ? Math.ceil((d.firstJoinAt.getTime() - d.cutoffAt.getTime()) / 60_000) : 0;
  return {
    day: d.day,
    status: d.status,
    settled: extra.settled,
    seconds: d.seconds,
    creditSeconds: extra.creditSeconds,
    creditWindowIds: extra.creditWindowIds,
    voiceSeconds: Math.max(0, d.seconds - extra.creditSeconds),
    requiredSeconds: d.requiredSeconds,
    firstJoinAt: d.firstJoinAt ? d.firstJoinAt.toISOString() : null,
    firstJoinClock: d.firstJoinAt ? istClock(d.firstJoinAt) : null,
    firstSessionId: extra.session.id,
    carried: extra.session.carried,
    cutoffClock: istClock(d.cutoffAt),
    baseLoginBy: d.baseLoginBy,
    loginExtraMin: Math.round(d.loginExtraSec / 60),
    onTime: d.onTime,
    minutesLate: Math.max(0, late),
    halfDay: d.halfDay,
    holidayName: extra.holidayName,
    leaveId: extra.leaveId,
    ems: extra.ems,
  };
}

export interface AttendanceTotals {
  workingDays: number;
  completed: number;
  partial: number;
  absent: number;
  leaveDays: number;
  holidays: number;
  presentDays: number;
  lateDays: number;
  shortDays: number;
  totalSeconds: number;
  creditSeconds: number;
  /** Completed ÷ working days, one decimal; null with no working days. */
  attendancePct: number | null;
  avgSecondsPresent: number | null;
}

/** Counts over settled days only (a day still in progress has no verdict yet). */
export function attendanceTotals(rows: DayRow[]): AttendanceTotals {
  const s = rows.filter((r) => r.settled && r.status !== "future" && r.status !== "untracked");
  const n = (st: DayStatus) => s.filter((r) => r.status === st).length;
  const completed = n("good");
  const partial = n("partial");
  const absent = n("missing");
  const workingDays = completed + partial + absent;
  const present = s.filter((r) => r.seconds > 0 || r.firstJoinAt);
  const totalSeconds = s.reduce((a, r) => a + r.seconds, 0);
  return {
    workingDays,
    completed,
    partial,
    absent,
    leaveDays: n("leave"),
    holidays: n("holiday"),
    presentDays: present.length,
    lateDays: s.filter((r) => (r.status === "good" || r.status === "partial") && r.firstJoinAt && !r.onTime).length,
    shortDays: s.filter((r) => (r.status === "good" || r.status === "partial") && r.seconds < r.requiredSeconds).length,
    totalSeconds,
    creditSeconds: s.reduce((a, r) => a + r.creditSeconds, 0),
    attendancePct: workingDays ? Math.round((completed / workingDays) * 1000) / 10 : null,
    avgSecondsPresent: present.length ? Math.round(totalSeconds / present.length) : null,
  };
}

// --------------------------------------------------------------------- leave

export interface LeaveInput {
  id: number;
  channelId?: string | null;
  uid: string;
  type: string;
  status: string;
  startAt: Date;
  endAt: Date;
  reason: string;
  documentUrl: string | null;
  approvedDays: string | null;
  reviewedById: string | null;
  reviewedAt: Date | null;
  createdAt: Date;
  halfDay: boolean;
  halfStart: string | null;
  halfEnd: string | null;
}

export type DeciderKind = "automated" | "hr-dashboard" | "ems" | "discord-staff" | "pending";

/**
 * Who or what decided a leave, from LeaveRequest.reviewedById:
 *   the bot's own id            → the automated leave review (leaveAuto.ts)
 *   "dashboard:EMS: <name>"     → granted in EMS (HR actions sync)
 *   "dashboard:<name>"          → granted on the DIS dashboard by the named HR member
 *   any other Discord id        → a staff member's decision in the Discord leave ticket
 */
export function leaveDecider(reviewedById: string | null, botId: string | null): { kind: DeciderKind; label: string } {
  if (!reviewedById) return { kind: "pending", label: "No decision recorded" };
  if (botId && reviewedById === botId) return { kind: "automated", label: "Automated leave review (DIS bot)" };
  if (reviewedById.startsWith("dashboard:EMS: ")) return { kind: "ems", label: `EMS, by ${reviewedById.slice("dashboard:EMS: ".length)}` };
  if (reviewedById.startsWith("dashboard:")) return { kind: "hr-dashboard", label: `DIS dashboard, by ${reviewedById.slice("dashboard:".length)}` };
  return { kind: "discord-staff", label: `Staff decision in the Discord leave ticket (Discord id ${reviewedById})` };
}

export interface LeaveRow {
  id: number;
  uid: string;
  type: string;
  typeLabel: string;
  status: string;
  statusLabel: string;
  dates: string;
  days: string[];
  dayCount: number;
  reason: string;
  /** Who typed the reason: the intern (Discord leave ticket), staff (dashboard grant), or as recorded in EMS. */
  reasonBy: "intern" | "staff" | "ems";
  documentProvided: boolean;
  requestedAt: string;
  decidedAt: string | null;
  decider: { kind: DeciderKind; label: string };
}

export function leaveRow(l: LeaveInput, days: string[], botId: string | null): LeaveRow {
  const decider = leaveDecider(l.reviewedById, botId);
  const typeLabel = l.halfDay ? `Half-day (${l.type})` : `${l.type[0]?.toUpperCase() ?? ""}${l.type.slice(1)}`;
  const dates = l.halfDay && l.halfStart && l.halfEnd
    ? `${fmtDayKey(days[0] ?? "")}, ${l.halfStart} to ${l.halfEnd} IST`
    : days.length === 1
      ? fmtDayKey(days[0]!)
      : l.approvedDays
        ? days.map(fmtDayKey).join("; ")
        : `${fmtDayKey(days[0] ?? "")} to ${fmtDayKey(days[days.length - 1] ?? "")}`;
  return {
    id: l.id,
    uid: l.uid,
    type: l.type,
    typeLabel,
    status: l.status,
    statusLabel:
      l.status === "approved"
        ? "Approved"
        : l.status === "rejected"
          ? "Not approved"
          : l.status === "pending"
            ? "Pending decision"
            : l.status === "revoked"
              ? "Approved, later revoked by staff"
              : l.status,
    dates,
    days,
    dayCount: l.halfDay ? 0.5 : days.length,
    reason: l.reason,
    // A Discord leave ticket (channel) carries the intern's own words; a dashboard grant carries what staff typed.
    reasonBy: l.channelId ? "intern" : decider.kind === "hr-dashboard" ? "staff" : decider.kind === "ems" ? "ems" : "intern",
    documentProvided: Boolean(l.documentUrl),
    requestedAt: fmtInstant(l.createdAt),
    decidedAt: l.reviewedAt ? fmtInstant(l.reviewedAt) : null,
    decider,
  };
}

// ------------------------------------------------------------------ warnings

export interface WarnInput {
  id: number;
  externalUid: string | null;
  source: string;
  kind: string;
  status: string;
  reason: string;
  days: string[];
  issuedBy: string;
  reviewedBy: string | null;
  createdAt: Date;
  sentAt: Date | null;
  ackDueAt: Date | null;
  acknowledgedAt: Date | null;
  dmChannelId: string | null;
  dmMessageId: string | null;
  strikeNumber: number | null;
  notes: { id: number; author: string; body: string; kind: string; notified: boolean; createdAt: Date }[];
}

/** One EMS warning as EMS reports it (api services/disMemberRecord.js). */
export interface EmsWarning {
  id: number;
  source: string;
  subject: string;
  description: string;
  issuedDate: string | null;
  warningNumber: number | null;
  final: boolean;
  withdrawn: boolean;
  acknowledged: boolean;
  acknowledgedAt: string | null;
  ackDueAt: string | null;
  reached: { dm: string | null; thread: string | null; email: string | null };
  reachedAt?: { dm: string | null; thread: string | null; email: string | null };
  /** formal_warnings.employee_response: written by EMS or staff (acknowledgement channel, withdrawal reason), never the intern. */
  emsNote?: string | null;
  disUid?: string | null;
}

export interface WarningRow {
  id: number;
  ref: string;
  uid: string | null;
  strikeNumber: number | null;
  standing: boolean;
  issuedAt: string;
  issuedDay: string | null;
  sourceLabel: string;
  issuedBy: string;
  ruleBreached: string;
  reason: string;
  evidence: { day: string; text: string }[];
  delivery: string[];
  acknowledgement: string;
  acknowledgementState: "acknowledged" | "acknowledged-late" | "outstanding" | "not-acknowledged" | "closed" | "not-applicable";
  statusLabel: string;
  explanation: string;
  notes: { id: number; author: string; body: string; kind: string; at: string; shownToIntern: boolean }[];
}

const SOURCE_LABEL: Record<string, string> = {
  auto: "DIS attendance system",
  manual: "DIS dashboard (HR)",
  command: "Discord /warn command (staff)",
  ems: "EMS (mirrored to DIS)",
};

export interface RulePolicy {
  loginBy: string;
  minHours: number;
  consecutiveShortDays: number;
}

export function ruleBreached(kind: string, source: string, p: RulePolicy): string {
  // An EMS mirror's kind is a default, not EMS's rule: the warning text says which rule.
  if (source === "ems") return "As stated in the EMS warning text (EMS strictness ladder).";
  if (kind === "hours") {
    // Only the attendance sweep issues on the hours rule itself; a staff-issued warning only carries the category staff picked.
    return source === "auto"
      ? `Attendance rule: join voice by ${p.loginBy} IST and serve at least ${p.minHours} hours on each working day; ${p.consecutiveShortDays} consecutive working days below the requirement produce one warning.`
      : "As stated in the warning text (category recorded by staff: attendance).";
  }
  if (kind === "conduct") return "Conduct rule, as stated in the warning text.";
  return "As stated in the warning text.";
}

/**
 * One issued warning, with what DIS recorded about its delivery and acknowledgement.
 * `dayText` gives the recorded attendance for an evidence day (null when the day is outside the record).
 */
export function warningRow(
  w: WarnInput,
  p: RulePolicy,
  dayText: (day: string) => string | null,
  ems: EmsWarning | null,
  now: Date,
  opts: { emsAvailable?: boolean; emsExplanations?: number } = {}
): WarningRow {
  const standing = w.strikeNumber !== null;
  const evidence = w.days.map((day) => ({ day, text: dayText(day) ?? "Outside the period of this record." }));
  const delivery: string[] = [];
  if (w.source === "ems") {
    delivery.push(`Issued in EMS; DIS holds a mirror of it (Warn #${w.id}, uid ${w.externalUid ?? "not recorded"}) created ${fmtInstant(w.sentAt ?? w.createdAt)}.`);
    if (ems) {
      const at = ems.reachedAt ?? { dm: null, thread: null, email: null };
      const step = (label: string, st: string | null, when: string | null) =>
        `${label}: ${st ? (st === "sent" ? "delivered" : st) : "not attempted"}${when ? ` (${fmtInstant(new Date(when))})` : ""}`;
      delivery.push(`EMS delivery ladder (EMS warning #${ems.id}): ${step("Discord DM", ems.reached.dm, at.dm)}; ${step("private thread", ems.reached.thread, at.thread)}; ${step("email", ems.reached.email, at.email)}.`);
      if (ems.emsNote) delivery.push(`EMS note on this warning (written by EMS or staff): "${ems.emsNote}"`);
    } else if (opts.emsAvailable) {
      delivery.push("EMS returned no matching warning for this mirror, so its delivery trail (DM, private thread, email) is not shown.");
    } else {
      delivery.push("The EMS delivery trail (DM, private thread, email) was not available from EMS when this record was generated.");
    }
  } else if (w.status === "dm-failed") {
    delivery.push(`Sent ${fmtInstant(w.sentAt)}. Discord delivery failed: neither the DM nor the private-thread fallback could be delivered. The warning stands on record.`);
  } else if (w.sentAt) {
    delivery.push(
      `Sent ${fmtInstant(w.sentAt)} on Discord (DM, or the private thread when DMs are closed; the route taken is not stored).` +
        (w.dmMessageId ? ` Discord message ${w.dmMessageId} in channel ${w.dmChannelId ?? "not recorded"}.` : "")
    );
  } else {
    delivery.push("No send time is recorded.");
  }
  if (w.reviewedBy) delivery.push(`Reviewed and sent by: ${w.reviewedBy}.`);

  let acknowledgement: string;
  let acknowledgementState: WarningRow["acknowledgementState"];
  const due = w.ackDueAt ? ` (deadline ${fmtInstant(w.ackDueAt)})` : "";
  if (w.acknowledgedAt) {
    const late = w.ackDueAt && w.acknowledgedAt > w.ackDueAt;
    acknowledgementState = late ? "acknowledged-late" : "acknowledged";
    acknowledgement = `Acknowledged ${fmtInstant(w.acknowledgedAt)}${late ? ", after the deadline" : ""}${due}.`;
  } else if (ems?.acknowledged) {
    acknowledgementState = "acknowledged";
    acknowledgement = `Acknowledged in EMS${ems.acknowledgedAt ? ` ${fmtInstant(new Date(ems.acknowledgedAt))}` : ""}.`;
  } else if (w.status === "ack-missed") {
    acknowledgementState = "not-acknowledged";
    acknowledgement = `Not acknowledged by the deadline${due}; closed by EMS.`;
  } else if (w.status === "revoked") {
    acknowledgementState = "closed";
    acknowledgement = "No acknowledgement recorded; the warning was withdrawn.";
  } else if (w.ackDueAt && w.ackDueAt.getTime() < now.getTime()) {
    acknowledgementState = "not-acknowledged";
    acknowledgement = `No acknowledgement recorded by the deadline${due}.`;
  } else if (w.ackDueAt) {
    acknowledgementState = "outstanding";
    acknowledgement = `Acknowledgement outstanding${due}.`;
  } else {
    acknowledgementState = w.source === "ems" ? "outstanding" : "not-applicable";
    acknowledgement = w.source === "ems" ? "The acknowledgement deadline is held by EMS; no acknowledgement is recorded in DIS." : "No acknowledgement deadline is recorded.";
  }

  const revoke = w.notes.find((n) => n.kind === "revoke");
  const statusLabel =
    w.status === "revoked"
      ? `Withdrawn${revoke ? ` ${fmtInstant(revoke.createdAt)} by ${revoke.author}` : ""}; no longer counted`
      : w.status === "ack-missed"
        ? `Closed by EMS at the acknowledgement deadline; ${standing ? "counted" : "not counted in the DIS warning count (EMS applies its own rule)"}`
        : w.status === "acknowledged"
          ? "Standing; acknowledged"
          : w.status === "dm-failed"
            ? "Standing; delivery failed"
            : "Standing";
  // Explanations are kept per strike day in EMS, not per warning: they are listed once, in the section's explanations table.
  const explanation = opts.emsExplanations
    ? "No explanation is recorded against this warning itself. The explanations the intern submitted in EMS are listed after the warnings."
    : opts.emsAvailable
      ? "No explanation from the intern is recorded in DIS or EMS for this period."
      : "No explanation from the intern is recorded in DIS" + (w.source === "ems" ? " (EMS records were not available)." : ".");

  return {
    id: w.id,
    ref: `Warn #${w.id}`,
    uid: w.externalUid,
    strikeNumber: w.strikeNumber,
    standing,
    issuedAt: fmtInstant(w.sentAt ?? w.createdAt),
    issuedDay: w.sentAt ? w.sentAt.toISOString() : w.createdAt.toISOString(),
    sourceLabel: SOURCE_LABEL[w.source] ?? w.source,
    issuedBy: w.issuedBy,
    ruleBreached: ruleBreached(w.kind, w.source, p),
    reason: w.reason,
    evidence,
    delivery,
    acknowledgement,
    acknowledgementState,
    statusLabel,
    explanation,
    notes: w.notes.map((n) => ({ id: n.id, author: n.author, body: n.body, kind: n.kind, at: fmtInstant(n.createdAt), shownToIntern: n.notified })),
  };
}

/** Only warnings that reached the intern count in the record; drafts were never issued. */
export function isIssued(status: string): boolean {
  return status !== "proposed" && status !== "dismissed";
}

// ------------------------------------------------------------------ meetings

export interface MeetingInput {
  attendanceId: number;
  meetingId: number;
  title: string;
  startAt: Date;
  durationMin: number;
  mandatory: boolean;
  source: string;
  status: string;
  actualJoinAt: Date | null;
  minutesLate: number;
  secondsAttended: number;
  leaveStatus: string | null;
}

export interface MeetingRow {
  ref: string;
  title: string;
  at: string;
  day: string;
  mandatory: boolean;
  status: string;
  statusLabel: string;
  joined: string;
  attended: string;
  note: string | null;
}

export const MEETING_STATUS_LABEL: Record<string, string> = {
  present: "Present",
  late: "Late",
  left_early: "Left early",
  absent: "Absent",
  excused: "Excused",
};

/** One meeting as the attendance tracker recorded it for this intern (MeetingAttendance). */
export function meetingRow(m: MeetingInput): MeetingRow {
  const mins = Math.round(m.secondsAttended / 60);
  return {
    ref: `Meeting #${m.meetingId}`,
    title: m.title,
    at: fmtInstant(m.startAt),
    day: m.startAt.toISOString(),
    mandatory: m.mandatory,
    status: m.status,
    statusLabel: MEETING_STATUS_LABEL[m.status] ?? m.status,
    joined: m.actualJoinAt ? `${istClock(m.actualJoinAt)} IST${m.minutesLate > 0 ? `, ${m.minutesLate} min after the start` : ""}` : "Did not join",
    attended: `${mins} of ${m.durationMin} min`,
    note:
      m.status === "excused"
        ? m.leaveStatus === "approved"
          ? "Excused: covered by approved leave."
          : "Excused."
        : m.source === "ems"
          ? "Scheduled in EMS."
          : null,
  };
}

export interface MeetingTotals {
  total: number;
  present: number;
  late: number;
  leftEarly: number;
  absent: number;
  excused: number;
}

export function meetingTotals(rows: MeetingRow[]): MeetingTotals {
  const n = (s: string) => rows.filter((r) => r.status === s).length;
  return { total: rows.length, present: n("present"), late: n("late"), leftEarly: n("left_early"), absent: n("absent"), excused: n("excused") };
}

// --------------------------------------------------------------- termination

export interface TerminationInput {
  id: number;
  reason: string;
  warnIds: string | null;
  by: string;
  kicked: boolean;
  error: string | null;
  createdAt: Date;
}

export interface TerminationRow {
  id: number;
  ref: string;
  at: string;
  ground: string;
  decidedBy: string;
  warnIds: number[];
  removal: string;
  notice: string;
}

export function terminationRow(t: TerminationInput): TerminationRow {
  const warnIds = (t.warnIds ?? "").split(",").map(Number).filter((n) => Number.isInteger(n) && n > 0);
  return {
    id: t.id,
    ref: `Termination #${t.id}`,
    at: fmtInstant(t.createdAt),
    ground: t.reason,
    decidedBy: t.by,
    warnIds,
    removal: t.kicked
      ? t.error
        ? `Recorded as removed from the Discord server (${t.error}).`
        : "Removed from the Discord server."
      : `Not removed from the Discord server${t.error ? `: ${t.error}` : ""}.`,
    notice: t.by.startsWith("EMS")
      ? "EMS ended the internship and asked DIS to remove the intern. DIS attempts a Discord DM with the recorded ground before removal; whether that DM was delivered is not stored. Notices sent by EMS (email, dashboard) are held in EMS."
      : "DIS attempts a Discord DM with the termination notice before removal; whether that DM was delivered is not stored.",
  };
}

// ------------------------------------------------------------------- summary

export interface SummaryInput {
  memberStatus: string;
  formerAt: Date | null;
  formerReason: string | null;
  terminations: TerminationRow[];
  standing: number;
  strikeLimit: number;
  /** The intern's project runs on the EMS strictness ladder (DIS automatic warnings are off for it). */
  emsLadder: boolean;
  enforcementMode: string;
  totals: AttendanceTotals;
  generatedAt: Date;
  meetings?: MeetingTotals;
}

export interface Summary {
  status: "Active" | "Internship ended" | "Former intern";
  outcome: string;
  rule: string;
  facts: string[];
}

export function summaryOf(s: SummaryInput): Summary {
  const t = s.totals;
  const last = s.terminations[0] ?? null;
  const status: Summary["status"] = last ? "Internship ended" : s.memberStatus === "former" ? "Former intern" : "Active";
  let outcome: string;
  if (last) {
    outcome =
      `The internship was ended on ${last.at} (${last.ref}). The recorded ground is: "${last.ground}" Recorded by: ${last.decidedBy}.` +
      (last.warnIds.length ? ` The termination record cites ${last.warnIds.map((id) => `Warn #${id}`).join(", ")}.` : "");
  } else if (s.memberStatus === "former") {
    outcome = `The intern is recorded as a former intern since ${fmtInstant(s.formerAt)}${s.formerReason ? `. The recorded reason is: "${s.formerReason}"` : "; no reason is recorded"}. No termination record is held in DIS.`;
  } else if (s.emsLadder) {
    outcome = `The internship is active as of ${fmtInstant(s.generatedAt)}. ${plural(s.standing, "standing warning")} ${s.standing === 1 ? "is" : "are"} on the DIS record. EMS keeps the warning count that applies to this intern.`;
  } else {
    outcome = `The internship is active as of ${fmtInstant(s.generatedAt)}. ${plural(s.standing, "standing warning")} ${s.standing === 1 ? "is" : "are"} on the DIS record, against a limit of ${s.strikeLimit}.`;
  }
  const rule = s.emsLadder
    ? "Warnings and terminations for this intern's project are administered by the EMS strictness ladder; DIS automatic warnings and the DIS warning limit do not apply to the project."
    : `Under the DIS enforcement rule, ${s.strikeLimit} standing warnings lead to termination for non-compliance (enforcement mode: ${s.enforcementMode}).`;
  const facts: string[] = [];
  if (t.workingDays) {
    facts.push(
      `${plural(t.workingDays, "working day")} settled in the period: requirements met on ${t.completed} (${t.attendancePct}%), partly met on ${t.partial}, absent on ${t.absent}.`
    );
  } else facts.push("No settled working days fall within the period.");
  facts.push(`Recorded working time: ${hm(t.totalSeconds)} over ${plural(t.presentDays, "day")} of presence${t.creditSeconds ? `, of which ${hm(t.creditSeconds)} is downtime credit` : ""}.`);
  if (t.lateDays) facts.push(`${plural(t.lateDays, "day")} with a first login after the applicable cutoff.`);
  if (t.shortDays) facts.push(`${plural(t.shortDays, "day")} below the required hours while present.`);
  if (s.meetings?.total) {
    const m = s.meetings;
    facts.push(
      `Meetings in the period: ${m.total}; present ${m.present}, late ${m.late}, left early ${m.leftEarly}, absent ${m.absent}, excused ${m.excused}.`
    );
  }
  if (t.leaveDays) facts.push(`${plural(t.leaveDays, "day")} covered by approved leave and ${plural(t.holidays, "public holiday")} excluded from attendance.`);
  return { status, outcome, rule, facts };
}

// ------------------------------------------------------------------- digest

/** Stable JSON (sorted keys) so the same data always gives the same digest. */
export function stableJson(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(stableJson).join(",")}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o)
    .filter((k) => o[k] !== undefined)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${stableJson(o[k])}`)
    .join(",")}}`;
}

/** SHA-256 of the record's data: printed on every page so a copy can be checked against a regenerated one. */
export function recordDigest(data: unknown): string {
  return createHash("sha256").update(stableJson(data)).digest("hex");
}

/** "CR-123456-20261216-20261221-202612211405": intern, period, generation minute (IST). */
export function reportIdOf(userId: string, from: string, to: string, at: Date): string {
  const stamp = at
    .toLocaleString("sv-SE", { timeZone: "Asia/Kolkata", hour12: false })
    .replace(/[^0-9]/g, "")
    .slice(0, 12);
  return `CR-${userId.slice(-6)}-${from.replace(/-/g, "")}-${to.replace(/-/g, "")}-${stamp}`;
}
