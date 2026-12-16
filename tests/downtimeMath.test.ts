import { describe, it, expect } from "vitest";
import {
  mergeSpans, subtractSpans, totalSeconds, workSpanOn, workParts,
  leaveSpansOn, memberCredit, loginExtensionSeconds, bootGap, MIN_OUTAGE_MS,
} from "../src/lib/downtimeMath.js";

// IST = UTC+5:30. 2026-12-15 is a Tuesday, 2026-12-19 a Saturday.
const policy = { windowStart: "11:30", loginBy: "14:00", minHours: 5.5, workdays: [1, 2, 3, 4, 5] };
const at = (iso: string) => new Date(iso).getTime();
const span = (a: string, b: string) => ({ start: at(a), end: at(b) });

describe("spans", () => {
  it("merges overlapping and touching spans", () => {
    expect(mergeSpans([{ start: 5, end: 8 }, { start: 0, end: 5 }, { start: 10, end: 12 }])).toEqual([
      { start: 0, end: 8 }, { start: 10, end: 12 },
    ]);
  });
  it("subtracts cut spans", () => {
    expect(subtractSpans([{ start: 0, end: 10 }], [{ start: 2, end: 4 }, { start: 8, end: 20 }])).toEqual([
      { start: 0, end: 2 }, { start: 4, end: 8 },
    ]);
  });
  it("totals in whole seconds (floors 2.5s to 2)", () => {
    expect(totalSeconds([{ start: 0, end: 1500 }, { start: 2000, end: 3000 }])).toBe(2);
  });
});

describe("workSpanOn", () => {
  it("is windowStart to loginBy + minHours (11:30–19:30 IST)", () => {
    expect(workSpanOn("2026-12-15", policy)).toEqual(span("2026-12-15T06:00:00Z", "2026-12-15T14:00:00Z"));
  });
});

describe("workParts", () => {
  it("clips a window to the work span of each working day", () => {
    // 19:20 IST Tue → 00:27 IST Wed: only 19:20–19:30 Tue counts.
    const parts = workParts(span("2026-12-15T13:50:01Z", "2026-12-15T18:57:10Z"), policy, new Set());
    expect(parts).toEqual([{ day: "2026-12-15", span: span("2026-12-15T13:50:01Z", "2026-12-15T14:00:00Z") }]);
  });
  it("skips weekends and holidays", () => {
    expect(workParts(span("2026-12-19T06:00:00Z", "2026-12-19T08:00:00Z"), policy, new Set())).toEqual([]);
    expect(workParts(span("2026-12-15T07:00:00Z", "2026-12-15T08:00:00Z"), policy, new Set(["2026-12-15"]))).toEqual([]);
  });
  it("gives nothing for a window before 11:30", () => {
    expect(workParts(span("2026-12-15T05:04:54Z", "2026-12-15T05:20:02Z"), policy, new Set())).toEqual([]);
  });
});

describe("leaveSpansOn", () => {
  const base = { startAt: new Date("2026-12-15T00:00:00Z"), endAt: new Date("2026-12-15T12:00:00Z"), approvedDays: null };
  it("full-day leave covers the whole local day", () => {
    const s = leaveSpansOn("2026-12-15", [{ ...base, halfDay: false, halfStart: null, halfEnd: null }]);
    expect(s).toEqual([span("2026-12-14T18:30:00Z", "2026-12-15T18:30:00Z")]);
  });
  it("half-day leave covers only its window", () => {
    const s = leaveSpansOn("2026-12-15", [{ ...base, halfDay: true, halfStart: "12:00", halfEnd: "15:00", approvedDays: "2026-12-15" }]);
    expect(s).toEqual([span("2026-12-15T06:30:00Z", "2026-12-15T09:30:00Z")]);
  });
  it("leave on another day covers nothing", () => {
    expect(leaveSpansOn("2026-12-16", [{ ...base, halfDay: false, halfStart: null, halfEnd: null }])).toEqual([]);
  });
});

describe("memberCredit", () => {
  const parts = [{ day: "2026-12-15", span: span("2026-12-15T07:22:55Z", "2026-12-15T08:39:55Z") }]; // 77 min
  it("credits the whole part when not in voice and not on leave", () => {
    expect(memberCredit(parts, [], [])).toEqual(new Map([["2026-12-15", 77 * 60]]));
  });
  it("tops up only the part not already covered by a real voice span", () => {
    const voice = [span("2026-12-15T07:22:55Z", "2026-12-15T07:52:55Z")]; // first 30 min still counted
    expect(memberCredit(parts, [], voice)).toEqual(new Map([["2026-12-15", 47 * 60]]));
  });
  it("gives nothing during approved leave", () => {
    const leave = [{ startAt: new Date("2026-12-15T00:00:00Z"), endAt: new Date("2026-12-15T12:00:00Z"), approvedDays: null, halfDay: false, halfStart: null, halfEnd: null }];
    expect(memberCredit(parts, leave, [])).toEqual(new Map());
  });
});

describe("loginExtensionSeconds", () => {
  it("is the outage overlap with windowStart..loginBy that day", () => {
    const windows = [
      span("2026-12-15T06:16:44Z", "2026-12-15T06:20:21Z"), // 3m37s
      span("2026-12-15T07:22:55Z", "2026-12-15T08:39:55Z"), // 12:52:55–14:00 → 67m05s
      span("2026-12-15T13:50:01Z", "2026-12-15T18:57:10Z"), // after 14:00 → 0
    ];
    expect(loginExtensionSeconds(windows, "2026-12-15", policy)).toBe(3 * 60 + 37 + 67 * 60 + 5);
  });
});

describe("loginExtensionSeconds when an outage contains the cutoff", () => {
  it("gives at least 15 min after the outage ends", () => {
    // 13:50�14:10 IST contains 14:00; overlap rule = 10 min, but cutoff must be >= 14:25
    const w = span("2026-12-15T08:20:00Z", "2026-12-15T08:40:00Z");
    expect(loginExtensionSeconds([w], "2026-12-15", policy)).toBe(25 * 60);
  });
  it("keeps the overlap rule when it is already later (Dec 15)", () => {
    const windows = [span("2026-12-15T06:16:44Z", "2026-12-15T06:20:21Z"), span("2026-12-15T07:22:55Z", "2026-12-15T08:39:55Z")];
    expect(loginExtensionSeconds(windows, "2026-12-15", policy)).toBe(3 * 60 + 37 + 67 * 60 + 5); // cutoff 15:10:42
  });
  it("does nothing special when the outage ends before the cutoff", () => {
    const w = span("2026-12-15T07:00:00Z", "2026-12-15T07:30:00Z"); // 12:30-13:00 IST
    expect(loginExtensionSeconds([w], "2026-12-15", policy)).toBe(30 * 60);
  });
});

describe("bootGap", () => {
  const now = new Date("2026-12-15T18:57:10Z");
  it("returns the gap when it is at least the minimum", () => {
    expect(bootGap(new Date("2026-12-15T13:50:01Z"), now)).toEqual(span("2026-12-15T13:50:01Z", "2026-12-15T18:57:10Z"));
  });
  it("ignores short gaps and a missing heartbeat", () => {
    expect(bootGap(new Date(now.getTime() - MIN_OUTAGE_MS + 1000), now)).toBeNull();
    expect(bootGap(null, now)).toBeNull();
  });
});
