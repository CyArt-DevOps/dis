import { describe, it, expect, vi } from "vitest";

vi.mock("../src/config/env.js", () => ({ env: {} }));

const lib = await import("../src/lib/conductRecord.js");
const { parseEmsRecord, fetchEmsRecord } = await import("../src/services/emsRecord.js");
const { EmsHttpError, IntegrationDisabled } = await import("../src/services/emsClient.js");

const P = { loginBy: "14:00", minHours: 5.5, consecutiveShortDays: 2 };
// 17 Dec 2026, 14:00 IST = 08:30 UTC
const cutoff = new Date("2026-12-17T08:30:00Z");

function day(over: Partial<Parameters<typeof lib.dayRow>[0]> = {}) {
  return {
    day: "2026-12-17",
    status: "partial" as const,
    seconds: 4 * 3600,
    firstJoinAt: new Date("2026-12-17T09:05:00Z"),
    onTime: false,
    cutoffAt: cutoff,
    baseLoginBy: "14:00",
    requiredSeconds: 5.5 * 3600,
    loginExtraSec: 0,
    halfDay: null,
    ...over,
  };
}
const extra = { settled: true, creditSeconds: 0, creditWindowIds: [], session: { id: 41, carried: false }, holidayName: null, leaveId: null, ems: null };

const warn = (over: Partial<Parameters<typeof lib.warningRow>[0]> = {}): Parameters<typeof lib.warningRow>[0] => ({
  id: 12,
  externalUid: "11111111-2222-3333-4444-555555555555",
  source: "auto",
  kind: "hours",
  status: "sent",
  reason: "Did not complete the required 5.5 hours on 2 consecutive working days.",
  days: ["2026-12-17"],
  issuedBy: "Attendance system",
  reviewedBy: "Priya (HR)",
  createdAt: new Date("2026-12-18T06:00:00Z"),
  sentAt: new Date("2026-12-18T06:30:00Z"),
  ackDueAt: new Date("2026-12-19T06:30:00Z"),
  acknowledgedAt: null,
  dmChannelId: "900",
  dmMessageId: "901",
  strikeNumber: 1,
  notes: [],
  ...over,
});

describe("formatting", () => {
  it("prints instants in IST whatever the server zone", () => {
    expect(lib.fmtInstant(new Date("2026-12-17T08:30:00Z"))).toBe("17 Dec 2026, 14:00 IST");
    expect(lib.fmtInstant(null)).toBe("Not recorded");
  });
  it("builds a report id from the intern, period and IST minute", () => {
    expect(lib.reportIdOf("123456789012345678", "2026-12-16", "2026-12-21", new Date("2026-12-21T08:35:00Z"))).toBe(
      "CR-345678-20261216-20261221-202612211405"
    );
  });
  it("gives the same digest for the same data whatever the key order", () => {
    expect(lib.recordDigest({ a: 1, b: [1, { c: 2, d: 3 }] })).toBe(lib.recordDigest({ b: [1, { d: 3, c: 2 }], a: 1 }));
    expect(lib.recordDigest({ a: 1 })).not.toBe(lib.recordDigest({ a: 2 }));
  });
});

describe("daily rows", () => {
  it("measures lateness against the cutoff that applied, outage move included", () => {
    const r = lib.dayRow(day(), extra);
    expect(r.firstJoinClock).toBe("14:35");
    expect(r.cutoffClock).toBe("14:00");
    expect(r.minutesLate).toBe(35);
    const moved = lib.dayRow(day({ cutoffAt: new Date(cutoff.getTime() + 20 * 60_000), loginExtraSec: 1200 }), extra);
    expect(moved.cutoffClock).toBe("14:20");
    expect(moved.loginExtraMin).toBe(20);
    expect(moved.minutesLate).toBe(15);
    expect(lib.dayRow(day({ onTime: true, firstJoinAt: new Date("2026-12-17T08:00:00Z") }), extra).minutesLate).toBe(0);
  });

  it("splits downtime credit out of the day total", () => {
    const r = lib.dayRow(day({ seconds: 6 * 3600 }), { ...extra, creditSeconds: 1800, creditWindowIds: [3] });
    expect(r.voiceSeconds).toBe(5.5 * 3600);
    expect(r.creditWindowIds).toEqual([3]);
  });

  it("finds the session of the first join, including one carried over midnight", () => {
    const start = new Date("2026-12-16T18:30:00Z"); // 17 Dec 00:00 IST
    const sessions = [
      { id: 7, joinedAt: new Date("2026-12-16T17:00:00Z"), leftAt: new Date("2026-12-16T19:00:00Z") },
      { id: 8, joinedAt: new Date("2026-12-17T09:05:00Z"), leftAt: null },
    ];
    expect(lib.firstSessionOf(new Date("2026-12-17T09:05:00Z"), start, sessions)).toEqual({ id: 8, carried: false });
    expect(lib.firstSessionOf(start, start, sessions)).toEqual({ id: 7, carried: true });
    expect(lib.firstSessionOf(null, start, sessions)).toEqual({ id: null, carried: false });
  });

  it("totals settled days only", () => {
    const rows = [
      lib.dayRow(day({ status: "good", seconds: 6 * 3600, onTime: true }), extra),
      lib.dayRow(day({ day: "2026-12-18" }), extra),
      lib.dayRow(day({ day: "2026-12-19", status: "missing", seconds: 0, firstJoinAt: null }), extra),
      lib.dayRow(day({ day: "2026-12-21", status: "missing", seconds: 0, firstJoinAt: null }), { ...extra, settled: false }),
    ];
    const t = lib.attendanceTotals(rows);
    expect(t).toMatchObject({ workingDays: 3, completed: 1, partial: 1, absent: 1, lateDays: 1, shortDays: 1, attendancePct: 33.3 });
    expect(t.totalSeconds).toBe(10 * 3600);
  });
});

describe("leave", () => {
  it("names who or what decided", () => {
    expect(lib.leaveDecider("999", "999").kind).toBe("automated");
    expect(lib.leaveDecider("dashboard:EMS: Asha", "999")).toEqual({ kind: "ems", label: "EMS, by Asha" });
    expect(lib.leaveDecider("dashboard:Priya", "999")).toEqual({ kind: "hr-dashboard", label: "DIS dashboard, by Priya" });
    expect(lib.leaveDecider("555", "999").kind).toBe("discord-staff");
    expect(lib.leaveDecider(null, "999").kind).toBe("pending");
  });
  it("marks a staff-entered reason as such and quotes it unchanged", () => {
    const l = lib.leaveRow(
      {
        id: 5, uid: "u", type: "sick", status: "approved", startAt: new Date("2026-12-17T06:00:00Z"), endAt: new Date("2026-12-18T12:00:00Z"),
        reason: "Fever — doctor's note attached", documentUrl: "x", approvedDays: null, reviewedById: "dashboard:Priya",
        reviewedAt: new Date("2026-12-17T07:00:00Z"), createdAt: new Date("2026-12-17T05:00:00Z"), halfDay: false, halfStart: null, halfEnd: null,
      },
      ["2026-12-17", "2026-12-18"],
      "999"
    );
    expect(l.reason).toBe("Fever — doctor's note attached");
    expect(l.reasonBy).toBe("staff");
    expect(lib.leaveRow({ ...(l as never), id: 6, uid: "v", type: "casual", status: "revoked", startAt: new Date("2026-12-17T06:00:00Z"), endAt: new Date("2026-12-17T12:00:00Z"), reason: "x", documentUrl: null, approvedDays: null, reviewedById: "555", reviewedAt: null, createdAt: new Date(), halfDay: false, halfStart: null, halfEnd: null, channelId: "777" }, ["2026-12-17"], "999")).toMatchObject({ reasonBy: "intern", statusLabel: "Approved, later revoked by staff" });
    expect(l.dayCount).toBe(2);
    expect(l.documentProvided).toBe(true);
    expect(l.dates).toBe("Thu, 17 Dec 2026 to Fri, 18 Dec 2026");
  });
});

describe("warnings", () => {
  const now = new Date("2026-12-21T06:00:00Z");
  const text = (d: string) => (d === "2026-12-17" ? "Attendance 2026-12-17: 4 h 00 min recorded." : null);

  it("records delivery as stored, without claiming the route taken", () => {
    const w = lib.warningRow(warn(), P, text, null, now);
    expect(w.delivery[0]).toMatch(/18 Dec 2026, 12:00 IST/);
    expect(w.delivery[0]).toMatch(/route taken is not stored/);
    expect(w.delivery[0]).toMatch(/message 901 in channel 900/);
    expect(w.ruleBreached).toMatch(/2 consecutive working days/);
    expect(w.evidence).toEqual([{ day: "2026-12-17", text: "Attendance 2026-12-17: 4 h 00 min recorded." }]);
  });

  it("states a missed acknowledgement deadline", () => {
    const w = lib.warningRow(warn(), P, text, null, now);
    expect(w.acknowledgementState).toBe("not-acknowledged");
    expect(w.acknowledgement).toMatch(/No acknowledgement recorded by the deadline/);
  });

  it("states a late acknowledgement", () => {
    const w = lib.warningRow(warn({ status: "acknowledged", acknowledgedAt: new Date("2026-12-19T08:00:00Z") }), P, text, null, now);
    expect(w.acknowledgementState).toBe("acknowledged-late");
  });

  it("never presents staff notes as the intern's explanation", () => {
    const w = lib.warningRow(
      warn({ notes: [{ id: 1, author: "Priya", body: "Intern says the internet was down.", kind: "note", notified: false, createdAt: now }] }),
      P,
      text,
      null,
      now
    );
    expect(w.explanation).toBe("No explanation from the intern is recorded in DIS.");
    expect(w.notes[0]!.body).toBe("Intern says the internet was down.");
  });

  it("shows a withdrawn warning as not counted, with who withdrew it", () => {
    const w = lib.warningRow(
      warn({ status: "revoked", strikeNumber: null, notes: [{ id: 2, author: "EMS fresh start", body: "Fresh start", kind: "revoke", notified: false, createdAt: now }] }),
      P,
      text,
      null,
      now
    );
    expect(w.standing).toBe(false);
    expect(w.statusLabel).toMatch(/^Withdrawn 21 Dec 2026, 11:30 IST by EMS fresh start; no longer counted/);
  });

  it("uses the EMS delivery trail and the intern's response for an EMS warning", () => {
    const ems = {
      id: 77, source: "attendance", subject: "Absent", description: "", issuedDate: "2026-12-18", warningNumber: 1, final: false, withdrawn: false,
      acknowledged: false, acknowledgedAt: null, ackDueAt: null, reached: { dm: "failed", thread: "sent", email: null },
      reachedAt: { dm: null, thread: "2026-12-18T12:30:00Z", email: null }, emsNote: "Acknowledged on Discord",
    };
    const w = lib.warningRow(warn({ source: "ems", kind: "conduct", ackDueAt: null }), P, text, ems, now);
    expect(w.delivery[1]).toBe(
      "EMS delivery ladder (EMS warning #77): Discord DM: failed; private thread: delivered (18 Dec 2026, 18:00 IST); email: not attempted."
    );
    expect(w.delivery[2]).toBe('EMS note on this warning (written by EMS or staff): "Acknowledged on Discord"');
    expect(w.explanation).toBe("No explanation from the intern is recorded in DIS (EMS records were not available).");
    const listed = lib.warningRow(warn({ source: "ems", ackDueAt: null }), P, text, ems, now, { emsAvailable: true, emsExplanations: 2 });
    expect(listed.explanation).toMatch(/listed after the warnings/);
    const noneInEms = lib.warningRow(warn({ source: "ems", ackDueAt: null }), P, text, null, now, { emsAvailable: true, emsExplanations: 0 });
    expect(noneInEms.delivery[1]).toMatch(/EMS returned no matching warning/);
    expect(noneInEms.explanation).toBe("No explanation from the intern is recorded in DIS or EMS for this period.");
    const none = lib.warningRow(warn({ source: "ems", ackDueAt: null }), P, text, null, now);
    expect(none.delivery[1]).toMatch(/not available from EMS/);
  });

  it("leaves drafts out", () => {
    expect(lib.isIssued("proposed")).toBe(false);
    expect(lib.isIssued("dismissed")).toBe(false);
    expect(lib.isIssued("ack-missed")).toBe(true);
  });
});

describe("summary and termination", () => {
  const totals = lib.attendanceTotals([]);
  const base = {
    memberStatus: "active", formerAt: null, formerReason: null, terminations: [], standing: 2, strikeLimit: 3,
    emsLadder: true, enforcementMode: "review", totals, generatedAt: new Date("2026-12-21T06:00:00Z"),
  };

  it("quotes the stored termination ground and cites its warnings", () => {
    const t = lib.terminationRow({
      id: 4, reason: "Internship ended: absent on 18 Dec with two warnings standing.", warnIds: "12,15", by: "EMS", kicked: true, error: null,
      createdAt: new Date("2026-12-19T10:00:00Z"),
    });
    expect(t.warnIds).toEqual([12, 15]);
    expect(t.notice).toMatch(/whether that DM was delivered is not stored/);
    const s = lib.summaryOf({ ...base, terminations: [t] });
    expect(s.status).toBe("Internship ended");
    expect(s.outcome).toContain('"Internship ended: absent on 18 Dec with two warnings standing."');
    expect(s.outcome).toContain("Warn #12, Warn #15");
    expect(s.rule).toMatch(/EMS strictness ladder/);
  });

  it("states an active internship plainly", () => {
    const s = lib.summaryOf(base);
    expect(s.status).toBe("Active");
    expect(s.outcome).toBe("The internship is active as of 21 Dec 2026, 11:30 IST. 2 standing warnings are on the DIS record. EMS keeps the warning count that applies to this intern.");
    expect(lib.summaryOf({ ...base, emsLadder: false }).outcome).toMatch(/against a limit of 3\.$/);
    expect(s.facts[0]).toBe("No settled working days fall within the period.");
    expect(lib.summaryOf({ ...base, emsLadder: false }).rule).toMatch(/DIS enforcement rule, 3 standing warnings/);
  });

  it("uses no judgemental wording", () => {
    const s = lib.summaryOf(base);
    const all = [s.outcome, s.rule, ...s.facts].join(" ");
    expect(all).not.toMatch(/excellent|poor|unsatisfactory|recommend|good|bad/i);
  });
});

describe("EMS record", () => {
  it("reads explanations and the deadline outcome", () => {
    const r = parseEmsRecord({
      tasks: [{ id: 6, title: "Parser", dueAt: "2026-12-10T12:30:00Z", extendedTo: "2026-12-15T12:30:00Z", extensionReason: "Exam week", status: "in_progress", outcome: "extended" }],
      excuses: [{ id: 9, day: "2026-12-10", kind: "absent", text: "Power cut", at: "2026-12-10T15:00:00Z", status: "rejected", strikeStatus: "active" }],
    });
    expect(r.available && r.excuses?.[0]?.text).toBe("Power cut");
    expect(r.available && r.tasks?.[0]?.outcome).toBe("extended");
  });
  it("keeps valid items and counts the rest", () => {
    const r = parseEmsRecord({
      employeeId: 42,
      tasks: [{ id: 1, title: "Research task", dueAt: "2026-12-18T12:30:00Z", status: "submitted", submittedAt: "2026-12-18T13:00:00Z" }, { id: 2 }],
      clock: [{ day: "2026-12-17", clockIn: "2026-12-17T06:00:00Z", clockOut: "2026-12-17T12:00:00Z", seconds: 21600 }],
    });
    expect(r.available).toBe(true);
    if (!r.available) return;
    expect(r.employeeId).toBe("42");
    expect(r.tasks).toHaveLength(1);
    expect(r.tasks![0]!.id).toBe("1");
    expect(r.dropped).toBe(1);
    expect(r.warnings).toEqual([]);
    expect(r.ladderRules).toBeNull();
  });

  it("never throws: a missing endpoint or disabled integration becomes a stated reason", async () => {
    const missing = await fetchEmsRecord("1", "2026-12-01", "2026-12-21", (async () => {
      throw new EmsHttpError(404, "not found");
    }) as never);
    expect(missing).toEqual({ available: false, reason: "EMS does not provide this record to DIS (endpoint not available)." });
    const off = await fetchEmsRecord("1", "2026-12-01", "2026-12-21", (async () => {
      throw new IntegrationDisabled();
    }) as never);
    expect(off.available).toBe(false);
    const odd = await fetchEmsRecord("1", "2026-12-01", "2026-12-21", (async () => "nope") as never);
    expect(odd).toEqual({ available: false, reason: "EMS answered in an unexpected format." });
  });
});

describe("rule breached", () => {
  it("names the hours rule only for the attendance sweep; staff warnings point to their own text", () => {
    expect(lib.ruleBreached("hours", "auto", P)).toMatch(/^Attendance rule: join voice by 14:00 IST/);
    expect(lib.ruleBreached("hours", "manual", P)).toBe("As stated in the warning text (category recorded by staff: attendance).");
    expect(lib.ruleBreached("conduct", "ems", P)).toBe("As stated in the EMS warning text (EMS strictness ladder).");
  });
});

describe("meetings", () => {
  const base = {
    attendanceId: 1, meetingId: 40, title: "Pod sync", startAt: new Date("2026-12-09T06:30:00Z"), durationMin: 30, mandatory: true,
    source: "dis", status: "late", actualJoinAt: new Date("2026-12-09T06:42:00Z"), minutesLate: 12, secondsAttended: 1080, leaveStatus: null,
  };
  it("states the join time, lateness and time attended", () => {
    const m = lib.meetingRow(base);
    expect(m).toMatchObject({ ref: "Meeting #40", at: "09 Dec 2026, 12:00 IST", statusLabel: "Late", joined: "12:12 IST, 12 min after the start", attended: "18 of 30 min", note: null });
  });
  it("names an excusal by leave and counts outcomes", () => {
    const ex = lib.meetingRow({ ...base, status: "excused", actualJoinAt: null, minutesLate: 0, secondsAttended: 0, leaveStatus: "approved" });
    expect(ex.joined).toBe("Did not join");
    expect(ex.note).toBe("Excused: covered by approved leave.");
    expect(lib.meetingTotals([lib.meetingRow(base), ex])).toEqual({ total: 2, present: 0, late: 1, leftEarly: 0, absent: 0, excused: 1 });
  });
});
