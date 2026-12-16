import { shiftDayKey, splitByTzDay, tzDayStartUtc } from "./time.js";
import { coveredDays, halfWindowOf, halfWindowUtc, localTimeOn } from "./halfDay.js";
import { isoWeekday } from "../services/holidays.js";
/** Outages shorter than this are ignored (spec D5). */
export const MIN_OUTAGE_MS = 3 * 60_000;
export function mergeSpans(spans) {
    const sorted = spans.filter((s) => s.end > s.start).map((s) => ({ ...s })).sort((a, b) => a.start - b.start);
    const out = [];
    for (const s of sorted) {
        const last = out[out.length - 1];
        if (last && s.start <= last.end)
            last.end = Math.max(last.end, s.end);
        else
            out.push(s);
    }
    return out;
}
export function subtractSpans(base, cut) {
    let rest = mergeSpans(base);
    for (const c of mergeSpans(cut)) {
        const next = [];
        for (const s of rest) {
            if (c.end <= s.start || c.start >= s.end) {
                next.push(s);
                continue;
            }
            if (c.start > s.start)
                next.push({ start: s.start, end: c.start });
            if (c.end < s.end)
                next.push({ start: c.end, end: s.end });
        }
        rest = next;
    }
    return rest;
}
export function totalSeconds(spans) {
    return Math.floor(mergeSpans(spans).reduce((n, s) => n + (s.end - s.start), 0) / 1000);
}
const intersect = (a, b) => {
    const start = Math.max(a.start, b.start);
    const end = Math.min(a.end, b.end);
    return end > start ? { start, end } : null;
};
/** The hours an intern can be working on a day: windowStart → loginBy + minHours (11:30–19:30 IST). */
export function workSpanOn(day, p) {
    const start = localTimeOn(day, p.windowStart).getTime();
    const end = localTimeOn(day, p.loginBy).getTime() + Math.round(p.minHours * 3600_000);
    return { start, end };
}
/** A window cut to the work span of each working, non-holiday local day it touches. */
export function workParts(w, p, holidays) {
    if (w.end <= w.start)
        return [];
    const out = [];
    for (const b of splitByTzDay(new Date(w.start), new Date(w.end))) {
        if (!p.workdays.includes(isoWeekday(b.day)) || holidays.has(b.day))
            continue;
        const part = intersect(w, workSpanOn(b.day, p));
        if (part)
            out.push({ day: b.day, span: part });
    }
    return out;
}
/** The parts of a local day an intern's approved leave excuses. */
export function leaveSpansOn(day, leaves) {
    const out = [];
    for (const l of leaves) {
        if (!coveredDays(l).includes(day))
            continue;
        const w = halfWindowOf(l);
        if (w) {
            const { start, end } = halfWindowUtc(day, w.start, w.end);
            out.push({ start: start.getTime(), end: end.getTime() });
        }
        else {
            out.push({ start: tzDayStartUtc(day).getTime(), end: tzDayStartUtc(shiftDayKey(day, 1)).getTime() });
        }
    }
    return out;
}
/**
 * Seconds per day one intern is owed for a window: the work parts, minus their
 * approved leave, minus time their real voice sessions already counted.
 */
export function memberCredit(parts, leaves, voice) {
    const out = new Map();
    for (const { day, span } of parts) {
        const owed = subtractSpans([span], [...leaveSpansOn(day, leaves), ...voice]);
        const s = totalSeconds(owed);
        if (s > 0)
            out.set(day, (out.get(day) ?? 0) + s);
    }
    return out;
}
/** Least time an intern gets to join after an outage that was still running at the cutoff. */
export const POST_OUTAGE_GRACE_MS = 15 * 60_000;
/**
 * How far that day's join cutoff moves: outage time inside windowStart..loginBy,
 * and when an outage contains the cutoff itself, at least until it ends + 15 min.
 */
export function loginExtensionSeconds(windows, day, p) {
    const loginBy = localTimeOn(day, p.loginBy).getTime();
    const join = { start: localTimeOn(day, p.windowStart).getTime(), end: loginBy };
    const inside = windows.map((w) => intersect(w, join)).filter((s) => s !== null);
    const overlap = totalSeconds(inside);
    const containing = windows.filter((w) => w.start < loginBy && w.end > loginBy);
    const afterEnd = containing.length ? Math.ceil((Math.max(...containing.map((w) => w.end)) + POST_OUTAGE_GRACE_MS - loginBy) / 1000) : 0;
    return Math.max(overlap, afterEnd);
}
/** The outage implied by the last heartbeat before this boot, if long enough. */
export function bootGap(lastBeat, now) {
    if (!lastBeat)
        return null;
    const gap = { start: lastBeat.getTime(), end: now.getTime() };
    return gap.end - gap.start >= MIN_OUTAGE_MS ? gap : null;
}
//# sourceMappingURL=downtimeMath.js.map