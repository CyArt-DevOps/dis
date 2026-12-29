import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useHrPost } from "../lib/hr";
import { navigate } from "../lib/router";
import "./record.css";

/**
 * Intern conduct and attendance record: the shareable per-intern report.
 * Rendered as a paper document (light, A4) on screen and in print; "Download
 * PDF" prints it (page numbers and the report id come from the @page rules).
 * Every figure comes from the server's record (services/conductRecord.ts);
 * this page only lays it out.
 */

type DayStatus = "good" | "partial" | "missing" | "leave" | "off" | "holiday" | "untracked" | "future";

interface DayRow {
  day: string;
  status: DayStatus;
  settled: boolean;
  seconds: number;
  creditSeconds: number;
  creditWindowIds: number[];
  voiceSeconds: number;
  requiredSeconds: number;
  firstJoinAt: string | null;
  firstJoinClock: string | null;
  firstSessionId: number | null;
  carried: boolean;
  cutoffClock: string;
  baseLoginBy: string;
  loginExtraMin: number;
  onTime: boolean;
  minutesLate: number;
  halfDay: { start: string; end: string } | null;
  holidayName: string | null;
  leaveId: number | null;
  ems: { clockIn: string | null; clockOut: string | null; seconds: number | null; lateByMinutes: number | null } | null;
}

interface WarningRow {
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
  acknowledgementState: string;
  statusLabel: string;
  explanation: string;
  notes: { id: number; author: string; body: string; kind: string; at: string; shownToIntern: boolean }[];
}

/** Warnings the Manager asked to show without record numbers or empty delivery, acknowledgement and explanation rows (29 Dec 2026). */
const PLAIN_WARN_IDS = new Set([1350001, 1350002, 1350003]);

/** Only while nothing was sent: once a delivery or acknowledgement is recorded, the rows show again. */
function hidesTrail(w: { id: number; delivery: string[]; acknowledgementState: string }): boolean {
  return (
    PLAIN_WARN_IDS.has(w.id) &&
    w.acknowledgementState === "not-applicable" &&
    w.delivery.every((d) => d === "No send time is recorded.")
  );
}

interface EmsWarning {
  id: number;
  subject: string;
  description: string;
  issuedDate: string | null;
  warningNumber: number | null;
  final: boolean;
  withdrawn: boolean;
  acknowledged: boolean;
  acknowledgedAt: string | null;
  reached: { dm: string | null; thread: string | null; email: string | null };
  emsNote?: string | null;
}

interface LeaveRow {
  id: number;
  uid: string;
  typeLabel: string;
  status: string;
  statusLabel: string;
  dates: string;
  dayCount: number;
  reason: string;
  reasonBy: "intern" | "staff" | "ems";
  documentProvided: boolean;
  requestedAt: string;
  decidedAt: string | null;
  decider: { kind: string; label: string };
}

interface TerminationRow {
  id: number;
  ref: string;
  at: string;
  ground: string;
  decidedBy: string;
  warnIds: number[];
  removal: string;
  notice: string;
}

interface Totals {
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
  attendancePct: number | null;
  avgSecondsPresent: number | null;
}

interface Record {
  reportId: string;
  digest: string;
  generatedAt: string;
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
  summary: {
    status: string;
    outcome: string;
    rule: string;
    facts: string[];
    standing: number;
    strikeLimit: number;
    totals: Totals;
    governedBy: string;
  };
  warnings: {
    rows: WarningRow[];
    draftsExcluded: number;
    emsOnly: EmsWarning[];
    explanations: { ref: string; day: string; kind: string; text: string; submittedAt: string; decision: string }[] | null;
  };
  deadlines: {
    available: boolean;
    note: string;
    rows: { ref: string; title: string; kind: string | null; due: string; submitted: string; extension: string; status: string; missed: boolean }[];
  };
  days: DayRow[];
  leave: LeaveRow[];
  meetings: {
    rows: { ref: string; title: string; at: string; mandatory: boolean; status: string; statusLabel: string; joined: string; attended: string; note: string | null }[];
    totals: { total: number; present: number; late: number; leftEarly: number; absent: number; excused: number };
  };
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

// ------------------------------------------------------------------ helpers

const STATUS: { [k in DayStatus]: { label: string; letter: string; color: string; dark: boolean } } = {
  good: { label: "Completed", letter: "C", color: "var(--good)", dark: true },
  partial: { label: "Partial (late or short)", letter: "P", color: "var(--warn)", dark: false },
  missing: { label: "Absent", letter: "A", color: "var(--bad)", dark: true },
  leave: { label: "Approved leave", letter: "L", color: "var(--leave)", dark: true },
  holiday: { label: "Public holiday", letter: "H", color: "var(--holiday)", dark: false },
  off: { label: "Non-working day", letter: "", color: "var(--off)", dark: false },
  untracked: { label: "Not tracked", letter: "", color: "#f6f7f9", dark: false },
  future: { label: "Not yet settled", letter: "", color: "#ffffff", dark: false },
};

function hm(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  return `${Math.floor(s / 3600)}h ${String(Math.floor((s % 3600) / 60)).padStart(2, "0")}m`;
}

function dayLabel(day: string, opts: Intl.DateTimeFormatOptions = { weekday: "short", day: "2-digit", month: "short" }): string {
  return new Date(day + "T00:00:00Z").toLocaleDateString("en-GB", { ...opts, timeZone: "UTC" });
}

function istClock(iso: string | null): string {
  if (!iso) return "-";
  return new Date(iso).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", hour12: false, timeZone: "Asia/Kolkata" });
}

function clockMin(hhmm: string): number {
  const [h, m] = hhmm.split(":").map(Number);
  return (h ?? 0) * 60 + (m ?? 0);
}

/** A row's effective status: a day not yet settled is shown, not judged. */
function shown(d: DayRow): DayStatus {
  return d.settled ? d.status : d.status === "off" || d.status === "holiday" || d.status === "leave" ? d.status : "future";
}

function Section({ n, title, lead, children, newPage }: { n: string; title: string; lead?: ReactNode; children: ReactNode; newPage?: boolean }) {
  return (
    <section className={`cr-section${newPage ? " cr-newpage" : ""}`}>
      <h2 className="cr-h2">
        <span className="cr-num">{n}</span>
        {title}
      </h2>
      <div className="cr-rule" />
      {lead ? <p className="cr-lead">{lead}</p> : null}
      {children}
    </section>
  );
}

function Tag({ status }: { status: DayStatus }) {
  const s = STATUS[status];
  return (
    <span className="cr-tag">
      <span className="cr-dot" style={{ background: s.color, outline: status === "future" ? "1px solid #d1d5db" : undefined }} />
      {s.label}
    </span>
  );
}

function Legend({ items }: { items: DayStatus[] }) {
  return (
    <div className="cr-legend">
      {items.map((k) => (
        <span key={k}>
          <span className="cr-dot" style={{ background: STATUS[k].color, outline: k === "future" ? "1px solid #d1d5db" : undefined }} />
          {STATUS[k].letter ? `${STATUS[k].letter} · ` : ""}
          {STATUS[k].label}
        </span>
      ))}
    </div>
  );
}

// ------------------------------------------------------------------- charts

const MEETING_COLOR: { [k: string]: string } = {
  present: "#0aac23",
  late: "#fbb315",
  left_early: "#f18a59",
  absent: "#dc3c3d",
  excused: "#4f7fd9",
};

/** Meeting outcomes as one segmented bar, each segment labelled with its count below. */
function MeetingBar({ t }: { t: { total: number; present: number; late: number; leftEarly: number; absent: number; excused: number } }) {
  const parts = [
    { k: "present", label: "Present", v: t.present },
    { k: "late", label: "Late", v: t.late },
    { k: "left_early", label: "Left early", v: t.leftEarly },
    { k: "absent", label: "Absent", v: t.absent },
    { k: "excused", label: "Excused", v: t.excused },
  ];
  return (
    <div style={{ margin: "4px 0 8px", breakInside: "avoid" }}>
      <div style={{ display: "flex", gap: 2, height: 12, borderRadius: 4, overflow: "hidden" }} aria-hidden>
        {parts.filter((p) => p.v).map((p) => (
          <div key={p.k} style={{ flex: p.v, background: MEETING_COLOR[p.k] }} title={`${p.label}: ${p.v}`} />
        ))}
      </div>
      <div className="cr-legend" style={{ marginTop: 4 }}>
        {parts.map((p) => (
          <span key={p.k}><span className="cr-dot" style={{ background: MEETING_COLOR[p.k] }} />{p.label} {p.v}</span>
        ))}
        <span>of {t.total} meeting(s)</span>
      </div>
    </div>
  );
}

/** Daily hours: voice time (solid) and downtime credit (hatched) per day, against the day's requirement (dashed). */
function HoursChart({ days }: { days: DayRow[] }) {
  const rows = days.filter((d) => d.status !== "untracked" && (d.status !== "off" || d.seconds > 0));
  if (!rows.length) return <div className="cr-missing">No working days in the period.</div>;
  const W = 720;
  const H = 190;
  const L = 34;
  const B = 22;
  const T = 8;
  const ch = H - B - T;
  const cw = W - L - 6;
  const maxH = Math.max(8, ...rows.map((d) => d.seconds / 3600)) ;
  const y = (h: number) => T + ch - (h / maxH) * ch;
  const slot = cw / rows.length;
  const bw = Math.max(1.5, Math.min(14, slot - 2));
  const every = Math.ceil(rows.length / 14);
  const ticks = [0, 2, 4, 6, 8, 10, 12, 14].filter((t) => t <= maxH);
  return (
    <svg className="cr-chart" viewBox={`0 0 ${W} ${H}`} role="img" aria-label="Daily working hours against the required hours">
      <defs>
        <pattern id="cr-hatch" width="4" height="4" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
          <rect width="4" height="4" fill="#cfe9d3" />
          <line x1="0" y1="0" x2="0" y2="4" stroke="#0aac23" strokeWidth="1.4" />
        </pattern>
      </defs>
      {ticks.map((t) => (
        <g key={t}>
          <line x1={L} x2={W - 6} y1={y(t)} y2={y(t)} stroke={t === 0 ? "#c2c2c2" : "#e7e7e7"} strokeWidth={1} />
          <text x={L - 6} y={y(t) + 3} fontSize="9" fill="#6b7280" textAnchor="end">{`${t}h`}</text>
        </g>
      ))}
      {rows.map((d, i) => {
        const x = L + i * slot + (slot - bw) / 2;
        const st = shown(d);
        const fill = st === "good" ? "#0aac23" : st === "partial" ? "#fbb315" : st === "missing" ? "#dc3c3d" : st === "leave" ? "#4f7fd9" : st === "holiday" ? "#9db7dc" : "#c9ced6";
        const vh = d.voiceSeconds / 3600;
        const crh = d.creditSeconds / 3600;
        const tip = `${dayLabel(d.day)}: ${hm(d.seconds)} of ${hm(d.requiredSeconds)} (${STATUS[st].label})${d.creditSeconds ? `, incl. ${hm(d.creditSeconds)} downtime credit` : ""}`;
        return (
          <g key={d.day}>
            <title>{tip}</title>
            <rect x={L + i * slot} y={T} width={slot} height={ch} fill="transparent" />
            {vh > 0 ? <rect x={x} y={y(vh)} width={bw} height={Math.max(0.5, y(0) - y(vh))} rx={Math.min(2, bw / 2)} fill={fill} /> : null}
            {crh > 0 ? <rect x={x} y={y(vh + crh)} width={bw} height={Math.max(0.5, y(vh) - y(vh + crh) - (vh > 0 ? 1 : 0))} fill="url(#cr-hatch)" /> : null}
            {d.seconds === 0 && st === "missing" ? <text x={x + bw / 2} y={y(0) - 3} fontSize="8" textAnchor="middle" fill="#dc3c3d" fontWeight="700">A</text> : null}
            {(st === "good" || st === "partial" || st === "missing") ? (
              <line x1={L + i * slot} x2={L + (i + 1) * slot} y1={y(d.requiredSeconds / 3600)} y2={y(d.requiredSeconds / 3600)} stroke="#111827" strokeWidth={1.2} strokeDasharray="3 2" />
            ) : null}
            {i % every === 0 ? (
              <text x={L + i * slot + slot / 2} y={H - 8} fontSize="8.5" fill="#6b7280" textAnchor="middle">{dayLabel(d.day, { day: "2-digit", month: "short" })}</text>
            ) : null}
          </g>
        );
      })}
    </svg>
  );
}

/** First login per working day (minutes after midnight IST) against the cutoff that applied that day. */
function LoginChart({ days }: { days: DayRow[] }) {
  const rows = days.filter((d) => d.status !== "off" && d.status !== "untracked" && d.status !== "holiday" && d.status !== "leave");
  if (!rows.length) return <div className="cr-missing">No working days in the period.</div>;
  const W = 720;
  const H = 170;
  const L = 40;
  const T = 8;
  const B = 22;
  const ch = H - T - B;
  const cw = W - L - 6;
  // Hour range wide enough for every login (a login just after midnight must not be drawn at 09:00).
  const joins = rows.filter((d) => d.firstJoinClock).map((d) => clockMin(d.firstJoinClock!));
  const lo = Math.min(9 * 60, Math.floor(Math.min(...joins, 9 * 60) / 120) * 120);
  const hi = Math.max(19 * 60, Math.ceil(Math.max(...joins, 19 * 60) / 120) * 120);
  const hours: number[] = [];
  for (let h = lo / 60; h <= hi / 60; h += 2) hours.push(h);
  const y = (m: number) => T + ((Math.min(hi, Math.max(lo, m)) - lo) / (hi - lo)) * ch;
  const slot = cw / rows.length;
  const every = Math.ceil(rows.length / 14);
  return (
    <svg className="cr-chart" viewBox={`0 0 ${W} ${H}`} role="img" aria-label="First login time each working day against the cutoff">
      {hours.map((h) => (
        <g key={h}>
          <line x1={L} x2={W - 6} y1={y(h * 60)} y2={y(h * 60)} stroke="#e7e7e7" />
          <text x={L - 6} y={y(h * 60) + 3} fontSize="9" fill="#6b7280" textAnchor="end">{`${String(h).padStart(2, "0")}:00`}</text>
        </g>
      ))}
      {rows.map((d, i) => {
        const cx = L + i * slot + slot / 2;
        const cut = clockMin(d.cutoffClock);
        const join = d.firstJoinClock ? clockMin(d.firstJoinClock) : null;
        const tip = `${dayLabel(d.day)}: ${d.firstJoinClock ? `first login ${d.firstJoinClock}` : "no login"}; cutoff ${d.cutoffClock}${d.loginExtraMin ? ` (moved ${d.loginExtraMin} min for an outage)` : ""}${d.minutesLate ? `; ${d.minutesLate} min late` : ""}`;
        return (
          <g key={d.day}>
            <title>{tip}</title>
            <line x1={L + i * slot + 1} x2={L + (i + 1) * slot - 1} y1={y(cut)} y2={y(cut)} stroke="#111827" strokeWidth={1.4} />
            {join === null ? (
              d.settled ? <text x={cx} y={y(hi) - 2} fontSize="8" textAnchor="middle" fill="#dc3c3d" fontWeight="700">A</text> : null
            ) : d.onTime ? (
              <circle cx={cx} cy={y(join)} r={Math.min(4, Math.max(2.5, slot / 3))} fill="#0aac23" stroke="#fff" strokeWidth={1} />
            ) : (
              <rect x={cx - 4} y={y(join) - 4} width={8} height={8} transform={`rotate(45 ${cx} ${y(join)})`} fill="#dc3c3d" stroke="#fff" strokeWidth={1} />
            )}
            {i % every === 0 ? (
              <text x={cx} y={H - 8} fontSize="8.5" fill="#6b7280" textAnchor="middle">{dayLabel(d.day, { day: "2-digit", month: "short" })}</text>
            ) : null}
          </g>
        );
      })}
    </svg>
  );
}

/** Calendar heatmap per month: status colour + letter, first login and minutes late. */
function Heatmap({ days }: { days: DayRow[] }) {
  const months = useMemo(() => {
    const by = new Map<string, DayRow[]>();
    for (const d of days) by.set(d.day.slice(0, 7), [...(by.get(d.day.slice(0, 7)) ?? []), d]);
    return [...by.entries()];
  }, [days]);
  return (
    <div className="cr-months">
      {months.map(([month, rows]) => {
        const first = new Date(`${month}-01T00:00:00Z`);
        const lead = (first.getUTCDay() + 6) % 7;
        const daysIn = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
        const byDay = new Map(rows.map((r) => [r.day, r]));
        const cells: ReactNode[] = [];
        for (let i = 0; i < lead; i++) cells.push(<div key={`b${i}`} className="cr-cell blank" />);
        for (let n = 1; n <= daysIn; n++) {
          const key = `${month}-${String(n).padStart(2, "0")}`;
          const r = byDay.get(key);
          const st: DayStatus = r ? shown(r) : "untracked";
          const s = STATUS[st];
          const meta = r && (st === "good" || st === "partial") ? `${r.firstJoinClock ?? ""}${r.minutesLate ? ` +${r.minutesLate}m` : ""}` : r && st === "holiday" ? (r.holidayName ?? "") : "";
          cells.push(
            <div
              key={key}
              className={`cr-cell${s.dark ? " dark" : ""}`}
              style={{ background: s.color, border: st === "future" || st === "untracked" ? "1px solid #e5e7eb" : undefined }}
              title={r ? `${dayLabel(key)}: ${s.label}${r.firstJoinClock ? `, first login ${r.firstJoinClock} (cutoff ${r.cutoffClock})` : ""}, ${hm(r.seconds)}` : `${dayLabel(key)}: outside the period`}
            >
              <span className="n">{n}</span>
              {s.letter ? <span className="l">{s.letter}</span> : null}
              {meta ? <span className="m">{meta}</span> : null}
            </div>
          );
        }
        return (
          <div key={month} className="cr-month">
            <div className="cr-month-name">{dayLabel(`${month}-01`, { month: "long", year: "numeric" })}</div>
            <div className="cr-cal">
              {["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].map((w) => (
                <div key={w} className="wd">{w}</div>
              ))}
              {cells}
            </div>
          </div>
        );
      })}
    </div>
  );
}

/** Warnings and the termination on one time axis over the period. */
function WarningTimeline({ r }: { r: Record }) {
  const from = Date.parse(r.period.from + "T00:00:00Z");
  const to = Date.parse(r.period.to + "T23:59:59Z");
  const span = Math.max(1, to - from);
  const W = 720;
  const H = 66;
  const L = 14;
  const cw = W - 2 * L;
  const x = (iso: string) => L + Math.min(1, Math.max(0, (Date.parse(iso) - from) / span)) * cw;
  const marks = r.warnings.rows.filter((w) => w.issuedDay).sort((p, q) => Date.parse(p.issuedDay!) - Date.parse(q.issuedDay!));
  // Badges sit above the axis, pushed apart so close dates stay readable; a leader line marks the true date.
  const GAP = 34;
  const placed: number[] = [];
  for (const w of marks) placed.push(Math.max(x(w.issuedDay!), (placed[placed.length - 1] ?? -Infinity) + GAP));
  const over = (placed[placed.length - 1] ?? 0) - (W - L - 12);
  if (over > 0) for (let i = 0; i < placed.length; i++) placed[i] = Math.max(L + 12 + i * GAP, placed[i]! - over);
  return (
    <svg className="cr-chart" viewBox={`0 0 ${W} ${H + 8}`} role="img" aria-label="Warnings issued over the period">
      <line x1={L} x2={W - L} y1={50} y2={50} stroke="#c2c2c2" strokeWidth={2} />
      <text x={L} y={68} fontSize="9" fill="#6b7280">{r.period.fromLabel}</text>
      <text x={W - L} y={68} fontSize="9" fill="#6b7280" textAnchor="end">{r.period.toLabel}</text>
      {marks.map((w, i) => {
        const ax = x(w.issuedDay!);
        const bx = placed[i]!;
        return (
          <g key={w.id}>
            <title>{`${PLAIN_WARN_IDS.has(w.id) ? "Warning" : w.ref}: ${w.statusLabel}, issued ${w.issuedAt}`}</title>
            <line x1={ax} x2={bx} y1={50} y2={30} stroke="#9ca3af" strokeWidth={1} />
            <circle cx={ax} cy={50} r={3} fill={w.standing ? "#dc3c3d" : "#9ca3af"} />
            <circle cx={bx} cy={22} r={9} fill={w.standing ? "#dc3c3d" : "#ffffff"} stroke={w.standing ? "#ffffff" : "#9ca3af"} strokeWidth={1.5} strokeDasharray={w.standing ? undefined : "2 2"} />
            <text x={bx} y={25.5} fontSize="9" fontWeight="700" textAnchor="middle" fill={w.standing ? "#fff" : "#6b7280"}>
              {w.strikeNumber ?? "–"}
            </text>
            <text x={bx} y={7} fontSize="8" textAnchor="middle" fill="#374151">{`#${w.id}`}</text>
          </g>
        );
      })}
    </svg>
  );
}

// --------------------------------------------------------------------- page

export function ConductRecordPage({ userId }: { userId: string }) {
  const hp = useHrPost();
  // The HR session changes identity on sign-in and expiry; the record loads once per input, not per session.
  const hpRef = useRef(hp);
  hpRef.current = hp;
  const params = new URLSearchParams(window.location.search);
  const [period, setPeriod] = useState<"full" | "month">(params.get("period") === "month" ? "month" : "full");
  const [month, setMonth] = useState(params.get("month") ?? new Date().toISOString().slice(0, 7));
  const [data, setData] = useState<Record | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const r = await hpRef.current<Record>(`/api/profile/${encodeURIComponent(userId)}/record`, { period, month }, "Open the conduct and attendance record");
      setData(r);
      const q = new URLSearchParams({ period, ...(period === "month" ? { month } : {}) });
      window.history.replaceState({}, "", `/member/${encodeURIComponent(userId)}/record?${q}`);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  }, [userId, period, month]);

  useEffect(() => {
    void load();
  }, [load]);

  // Page footer (report id + page numbers) and the PDF file name.
  useEffect(() => {
    if (!data) return;
    const prev = document.title;
    const safe = data.intern.name.replace(/[^A-Za-z0-9]+/g, "_").replace(/^_|_$/g, "");
    document.title = `CyArt_Conduct_Record_${safe}_${data.period.from}_to_${data.period.to}`;
    const style = document.createElement("style");
    const esc = (s: string) => s.replace(/["\\]/g, "");
    style.textContent = `@page { size: A4; margin: 14mm 14mm 16mm; background: #fff;
      @bottom-left { content: "${esc(data.reportId)} · Confidential: ${esc(data.intern.name)}"; font: 7pt Geist, sans-serif; color: #6b7280; }
      @bottom-right { content: "Page " counter(page) " of " counter(pages); font: 7pt Geist, sans-serif; color: #6b7280; } }`;
    document.head.appendChild(style);
    return () => {
      document.title = prev;
      style.remove();
    };
  }, [data]);

  const months = useMemo(() => {
    const out: string[] = [];
    const now = new Date();
    for (let i = 0; i < 9; i++) out.push(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1)).toISOString().slice(0, 7));
    return out;
  }, []);

  const downloadJson = () => {
    if (!data) return;
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${data.reportId}.json`;
    a.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
  };

  return (
    <div className="cr-backdrop">
      <div className="cr-toolbar">
        <div className="cr-group">
          <button type="button" className="cr-btn" onClick={() => navigate(`/member/${encodeURIComponent(userId)}`)}>
            ← Profile
          </button>
          <button type="button" className="cr-btn" aria-pressed={period === "full"} onClick={() => setPeriod("full")}>
            Full internship
          </button>
          <button type="button" className="cr-btn" aria-pressed={period === "month"} onClick={() => setPeriod("month")}>
            Month
          </button>
          {period === "month" ? (
            <select value={month} onChange={(e) => setMonth(e.target.value)} aria-label="Month">
              {months.map((m) => (
                <option key={m} value={m}>{dayLabel(`${m}-01`, { month: "long", year: "numeric" })}</option>
              ))}
            </select>
          ) : null}
        </div>
        <div className="cr-group">
          <button type="button" className="cr-btn" disabled={!data} onClick={downloadJson} title="The record's data, for audit">
            Download data (JSON)
          </button>
          <button type="button" className="cr-btn cr-primary" disabled={!data || loading} onClick={() => window.print()} title="Print, or choose Save as PDF">
            Download PDF
          </button>
        </div>
      </div>
      {error ? (
        <div className="cr-paper">
          <p className="cr-p">The record could not be loaded: {error}</p>
          <button type="button" className="cr-btn cr-primary" onClick={() => void load()}>Try again</button>
        </div>
      ) : !data ? (
        <div className="cr-paper"><p className="cr-lead">{loading ? "Preparing the record…" : "Waiting for HR sign-in…"}</p></div>
      ) : (
        <RecordDocument r={data} />
      )}
    </div>
  );
}

function RecordDocument({ r }: { r: Record }) {
  const t = r.summary.totals;
  const ems = r.summary.governedBy === "EMS strictness ladder";
  // Non-working days appear only when time was recorded on them (that time counts in the totals).
  const workRows = r.days.filter((d) => d.status !== "untracked" && (d.status !== "off" || d.seconds > 0));
  const statusClass = r.summary.status === "Active" ? "active" : r.summary.status === "Internship ended" ? "ended" : "former";
  const emsClock = r.days.some((d) => d.ems);
  return (
    <article className="cr-paper">
      <img className="cr-letterhead" src="/record-letterhead.png" alt="CyArt" />
      <div className="cr-kicker">Intern conduct and attendance record</div>
      <h1 className="cr-title">{r.intern.name}</h1>
      <div className="cr-sub">
        {r.period.label} · {r.period.fromLabel} to {r.period.toLabel} · All times {r.timezone}
      </div>

      {/* 1. Header */}
      <Section n="1" title="Identification">
        <div className="cr-grid">
          <Field k="Full name" v={r.intern.name} />
          <Field k="Discord user id" v={r.intern.discordId} mono />
          <Field k="Discord username" v={r.intern.discordTag ? `@${r.intern.discordTag}` : "Not recorded"} />
          <Field k="EMS employee id" v={r.intern.emsId ?? "Not available (held in EMS)"} mono={Boolean(r.intern.emsId)} />
          <Field k="Project" v={r.intern.project ?? "Not recorded"} />
          <Field k="Module / pod" v={`${r.intern.module ?? "-"} / ${r.intern.pod ?? "-"}`} />
          <Field k="Batch" v={r.intern.batch ?? "Not recorded"} />
          <Field k="Joined the CyArt server" v={r.intern.joinedServer} />
          <Field k="Registration" v={r.intern.registered} />
          <Field k="Attendance tracked from" v={r.intern.trackedFrom} />
          <Field k="Period covered" v={`${r.period.fromLabel} to ${r.period.toLabel}`} />
          <Field k="Status" v={r.intern.status} />
          <Field k="Report id" v={r.reportId} mono />
          <Field k="Generated" v={r.generatedAt} />
          <Field k="Generated by" v={`${r.generatedBy}; requested by ${r.requestedBy}`} />
        </div>
        <p className="cr-ref" style={{ marginTop: 6 }}>Record digest (SHA-256 of the record's data): {r.digest}</p>
      </Section>

      {/* 2. Summary */}
      <Section n="2" title="Summary" lead={`${r.period.endedNote ? `${r.period.endedNote} ` : ""}Figures cover settled days only (through ${dayLabel(r.period.settledThrough, { day: "2-digit", month: "short", year: "numeric" })}); a day still in progress is shown but not judged.`}>
        <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
          <span className={`cr-status ${statusClass}`}>{r.summary.status}</span>
          <span className="cr-sub">Warnings administered by: {r.summary.governedBy}</span>
        </div>
        <div className="cr-kpis">
          <div className="cr-kpi">
            <div className="cr-k">Standing warnings</div>
            <div className="cr-kv">
              {r.summary.standing}
              {ems ? null : <span style={{ fontSize: "10pt", color: "var(--muted)" }}> of {r.summary.strikeLimit}</span>}
            </div>
            {ems ? (
              <div className="cr-ks">On the DIS record; EMS keeps the applicable count</div>
            ) : (
              <div className="cr-pips" aria-hidden>
                {Array.from({ length: r.summary.strikeLimit }, (_, i) => (
                  <span key={i} className={`cr-pip${i < r.summary.standing ? " on" : ""}`} />
                ))}
              </div>
            )}
          </div>
          <div className="cr-kpi">
            <div className="cr-k">Attendance</div>
            <div className="cr-kv">{t.attendancePct === null ? "-" : `${t.attendancePct}%`}</div>
            <div className="cr-ks">{t.completed} of {t.workingDays} working days met in full</div>
          </div>
          <div className="cr-kpi">
            <div className="cr-k">Recorded hours</div>
            <div className="cr-kv">{hm(t.totalSeconds)}</div>
            <div className="cr-ks">{t.avgSecondsPresent ? `${hm(t.avgSecondsPresent)} per day present` : "No presence"}</div>
          </div>
          <div className="cr-kpi">
            <div className="cr-k">Absent / late / short</div>
            <div className="cr-kv">{t.absent} / {t.lateDays} / {t.shortDays}</div>
            <div className="cr-ks">{t.leaveDays} leave day(s), {t.holidays} holiday(s)</div>
          </div>
        </div>
        <div className="cr-outcome">
          <div className="cr-k">Outcome</div>
          <p className="cr-p" style={{ color: "var(--ink)" }}>{r.summary.outcome}</p>
          <div className="cr-k">Applicable rule</div>
          <p className="cr-p">{r.summary.rule}</p>
        </div>
        <ul className="cr-ul">
          {r.summary.facts.map((f) => (
            <li key={f}>{f}</li>
          ))}
        </ul>
      </Section>

      {/* 3. Warnings */}
      <Section
        n="3"
        title="Warnings"
        newPage
        lead={`${r.warnings.rows.length} warning(s) issued in the period, oldest first. Filled markers are standing warnings (numbered in the count); dashed markers were withdrawn.${r.warnings.draftsExcluded ? ` ${r.warnings.draftsExcluded} draft(s) that were never issued to the intern are not included.` : ""}`}
      >
        {r.warnings.rows.length ? <WarningTimeline r={r} /> : <div className="cr-missing">No warnings were issued to the intern in the period.</div>}
        {r.warnings.rows.map((w) => (
          <div key={w.id} className={`cr-warn${w.standing ? "" : " withdrawn"}`}>
            <div className="cr-warn-head">
              <span className="cr-warn-title">
                {w.strikeNumber ? (ems ? `Standing warning ${w.strikeNumber} on the DIS record` : `Warning ${w.strikeNumber} of ${r.summary.strikeLimit}`) : "Warning (not counted)"}{PLAIN_WARN_IDS.has(w.id) ? "" : ` · ${w.ref}`}
              </span>
              <span className="cr-ref">{w.uid && !PLAIN_WARN_IDS.has(w.id) ? `uid ${w.uid}` : ""}</span>
            </div>
            <dl className="cr-dl">
              <dt>Issued</dt>
              <dd>{w.issuedAt}. Issued by: {w.issuedBy}. Recorded through: {w.sourceLabel}.</dd>
              <dt>Status</dt>
              <dd>{w.statusLabel}</dd>
              <dt>Rule breached</dt>
              <dd>{w.ruleBreached}</dd>
              <dt>Warning text</dt>
              <dd><div className="cr-quote">{w.reason}</div></dd>
              {w.evidence.length ? (
                <>
                  <dt>Evidence</dt>
                  <dd>
                    <ul className="cr-ul" style={{ paddingLeft: 14 }}>
                      {w.evidence.map((e) => (
                        <li key={e.day}>
                          <b>{dayLabel(e.day, { weekday: "short", day: "2-digit", month: "short", year: "numeric" })}</b>: {e.text}
                        </li>
                      ))}
                    </ul>
                  </dd>
                </>
              ) : null}
              {hidesTrail(w) ? null : (
                <>
                  <dt>Delivery</dt>
                  <dd>{w.delivery.map((x) => <div key={x}>{x}</div>)}</dd>
                  <dt>Acknowledgement</dt>
                  <dd>{w.acknowledgement}</dd>
                  <dt>Intern's explanation</dt>
                  <dd>{w.explanation}</dd>
                </>
              )}
              {w.notes.length ? (
                <>
                  <dt>Staff notes</dt>
                  <dd>
                    {w.notes.map((n) => (
                      <div key={n.id}>
                        <span className="cr-ref">{PLAIN_WARN_IDS.has(w.id) ? "" : `WarnNote #${n.id} · `}{n.at} · {n.author} · {n.kind === "revoke" ? "withdrawal" : "note"}{n.shownToIntern ? " · sent to the intern" : ""}</span>
                        <div className="cr-quote">{n.body}</div>
                      </div>
                    ))}
                  </dd>
                </>
              ) : null}
            </dl>
          </div>
        ))}
        {r.warnings.emsOnly.length ? (
          <>
            <h3 className="cr-h3">Warnings held in EMS only</h3>
            <table className="cr-table">
              <thead><tr><th>EMS id</th><th>Date</th><th>Subject</th><th>Reached</th><th>Acknowledged</th><th>EMS note</th></tr></thead>
              <tbody>
                {r.warnings.emsOnly.map((w) => (
                  <tr key={w.id}>
                    <td className="nowrap">#{w.id}{w.final ? " (final)" : ""}{w.withdrawn ? " (withdrawn)" : ""}</td>
                    <td className="nowrap">{w.issuedDate ?? "-"}</td>
                    <td>{w.subject}</td>
                    <td>DM {w.reached.dm ?? "-"}, thread {w.reached.thread ?? "-"}, email {w.reached.email ?? "-"}</td>
                    <td>{w.acknowledged ? `Yes${w.acknowledgedAt ? `, ${new Date(w.acknowledgedAt).toLocaleString("en-GB", { timeZone: "Asia/Kolkata" })}` : ""}` : "No"}</td>
                    <td>{w.emsNote ?? "-"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </>
        ) : null}
        <h3 className="cr-h3">Explanations submitted by the intern</h3>
        {r.warnings.explanations === null ? (
          <div className="cr-missing">Explanations are submitted in EMS against a strike day. {r.ems.available ? "EMS did not include them in its answer." : r.ems.note}</div>
        ) : r.warnings.explanations.length ? (
          <>
            <p className="cr-lead">The intern's own words, quoted as submitted in EMS against each strike day, with the decision taken on them.</p>
            <table className="cr-table">
              <thead><tr><th>Ref</th><th>Strike day</th><th>Strike</th><th>Explanation as submitted</th><th>Submitted</th><th>Decision</th></tr></thead>
              <tbody>
                {r.warnings.explanations.map((x) => (
                  <tr key={x.ref}>
                    <td className="nowrap cr-ref">{x.ref}</td>
                    <td className="nowrap">{x.day}</td>
                    <td>{x.kind}</td>
                    <td style={{ whiteSpace: "pre-wrap" }}>"{x.text}"</td>
                    <td>{x.submittedAt}</td>
                    <td>{x.decision}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </>
        ) : (
          <div className="cr-missing">The intern submitted no explanation in EMS during the period.</div>
        )}
        {!r.ems.available ? <div className="cr-missing" style={{ marginTop: 8 }}>EMS delivery trail and acknowledgements: {r.ems.note}</div> : null}
      </Section>

      {/* 4. Deadlines */}
      <Section n="4" title="Task deadlines" lead="EMS tasks and the research task, with their due dates, submissions and any extension.">
        {r.deadlines.available ? (
          r.deadlines.rows.length ? (
            <table className="cr-table">
              <thead><tr><th>Ref</th><th>Task</th><th>Due</th><th>Submitted</th><th>Extension</th><th>Outcome</th></tr></thead>
              <tbody>
                {r.deadlines.rows.map((d) => (
                  <tr key={d.ref}>
                    <td className="nowrap cr-ref">{d.ref}</td>
                    <td>{d.title}{d.kind ? ` (${d.kind})` : ""}</td>
                    <td>{d.due}</td>
                    <td>{d.submitted}</td>
                    <td>{d.extension}</td>
                    <td>{d.missed ? <span className="cr-tag"><span className="cr-dot" style={{ background: "var(--bad)" }} />Missed</span> : <span className="cr-tag"><span className="cr-dot" style={{ background: "var(--good)" }} />Met</span>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <div className="cr-missing">No task deadlines fall within the period.</div>
          )
        ) : null}
        <p className="cr-lead" style={{ marginTop: 6 }}>{r.deadlines.available ? r.deadlines.note : <span className="cr-missing" style={{ display: "block" }}>Not available: {r.deadlines.note}</span>}</p>
      </Section>

      {/* 5. Working hours */}
      <Section
        n="5"
        title="Working hours"
        lead={`Recorded working time per day (voice presence on the CyArt Discord server, plus downtime credit where an outage applied) against the hours required that day (dashed line).${emsClock ? " EMS clock-in and clock-out are shown in the table." : ""}`}
      >
        <HoursChart days={r.days} />
        <div className="cr-legend">
          <span><span className="cr-dot" style={{ background: "#0aac23" }} />Completed</span>
          <span><span className="cr-dot" style={{ background: "#fbb315" }} />Partial</span>
          <span><span className="cr-dot" style={{ background: "#dc3c3d" }} />A · Absent</span>
          <span><span className="cr-dot" style={{ background: "#4f7fd9" }} />Leave</span>
          <span><svg width="10" height="10" aria-hidden><rect width="10" height="10" fill="url(#cr-hatch)" /></svg>Downtime credit</span>
          <span><svg width="16" height="8" aria-hidden><line x1="0" x2="16" y1="4" y2="4" stroke="#111827" strokeDasharray="3 2" strokeWidth="1.4" /></svg>Required hours</span>
        </div>
        {!emsClock ? <div className="cr-missing">EMS clock-in and clock-out: {r.ems.available ? "EMS returned no clock-in records for this intern in the period." : r.ems.note}</div> : null}
      </Section>

      {/* 6. Lateness and daily login */}
      <Section
        n="6"
        title="Daily login and lateness"
        lead="First voice login each working day against the cutoff that applied that day (solid line). The cutoff moves later on a day with a recorded outage. Circles are on time; diamonds are late."
      >
        <LoginChart days={r.days} />
        <div className="cr-legend">
          <span><svg width="10" height="10" aria-hidden><circle cx="5" cy="5" r="4" fill="#0aac23" /></svg>On time</span>
          <span><svg width="10" height="10" aria-hidden><rect x="2" y="2" width="6" height="6" transform="rotate(45 5 5)" fill="#dc3c3d" /></svg>Late</span>
          <span><b style={{ color: "#dc3c3d" }}>A</b> No login (absent)</span>
          <span><svg width="16" height="8" aria-hidden><line x1="0" x2="16" y1="4" y2="4" stroke="#111827" strokeWidth="1.4" /></svg>Cutoff that day</span>
        </div>
        <h3 className="cr-h3">Calendar</h3>
        <Legend items={["good", "partial", "missing", "leave", "holiday", "off", "future"]} />
        <Heatmap days={r.days} />
        <h3 className="cr-h3">Daily register</h3>
        <p className="cr-lead">One row per working, leave or holiday day in the period, and any other day with recorded time. Source: Attendance (day total), VoiceSession (first login), DowntimeCredit (credit).</p>
        <table className="cr-table">
          <thead>
            <tr>
              <th>Day</th><th>Verdict</th><th className="r">First login</th><th className="r">Cutoff</th><th className="r">Late</th><th className="r">Hours</th><th className="r">Required</th><th className="r">Credit</th>
              {emsClock ? <th>EMS clock</th> : null}
              <th>Record</th>
            </tr>
          </thead>
          <tbody>
            {workRows.map((d) => {
              const st = shown(d);
              return (
                <tr key={d.day}>
                  <td className="nowrap">{dayLabel(d.day, { weekday: "short", day: "2-digit", month: "short", year: "numeric" })}</td>
                  <td>
                    <Tag status={st} />
                    {d.halfDay ? <div className="cr-ref">half-day leave {d.halfDay.start}–{d.halfDay.end}</div> : null}
                    {d.holidayName ? <div className="cr-ref">{d.holidayName}</div> : null}
                  </td>
                  <td className="r nowrap">{d.firstJoinClock ?? "-"}{d.carried ? "*" : ""}</td>
                  <td className="r">{d.cutoffClock}{d.loginExtraMin ? <div className="cr-ref">+{d.loginExtraMin} min outage</div> : null}</td>
                  <td className="r nowrap">{d.minutesLate ? `${d.minutesLate} min` : "-"}</td>
                  <td className="r nowrap">{hm(d.seconds)}</td>
                  <td className="r nowrap">{st === "leave" || st === "holiday" ? "-" : hm(d.requiredSeconds)}</td>
                  <td className="r nowrap">{d.creditSeconds ? hm(d.creditSeconds) : "-"}</td>
                  {emsClock ? (
                    <td className="nowrap">
                      {d.ems ? `${istClock(d.ems.clockIn)}–${istClock(d.ems.clockOut)}` : "-"}
                      {d.ems?.lateByMinutes ? <div className="cr-ref">EMS: late {d.ems.lateByMinutes} min</div> : null}
                    </td>
                  ) : null}
                  <td className="cr-ref">
                    {d.firstSessionId ? `VS #${d.firstSessionId}` : ""}
                    {d.leaveId ? ` Leave #${d.leaveId}` : ""}
                    {d.creditWindowIds.length ? ` DW #${d.creditWindowIds.join(", #")}` : ""}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
        <p className="cr-ref">* Present from 00:00: a voice session carried over from the previous day. VS = VoiceSession, DW = DowntimeWindow.</p>
      </Section>

      {/* 7. Leave */}
      <Section n="7" title="Leave" newPage lead="Every leave request that overlaps the period, as submitted and as decided. Reasons are quoted as recorded.">
        {r.leave.length ? (
          <table className="cr-table">
            <thead><tr><th>Ref</th><th>Type</th><th>Dates</th><th className="r">Days</th><th>Reason as recorded</th><th>Decision</th></tr></thead>
            <tbody>
              {r.leave.map((l) => (
                <tr key={l.id}>
                  <td className="nowrap cr-ref">Leave #{l.id}</td>
                  <td>{l.typeLabel}</td>
                  <td>{l.dates}<div className="cr-ref">requested {l.requestedAt}</div></td>
                  <td className="r nowrap">{l.dayCount}</td>
                  <td>
                    <div style={{ whiteSpace: "pre-wrap" }}>"{l.reason}"</div>
                    <div className="cr-ref">{l.reasonBy === "intern" ? "Given by the intern" : l.reasonBy === "ems" ? "As recorded in EMS" : "Entered by staff when granting"}{l.documentProvided ? " · supporting document provided" : ""}</div>
                  </td>
                  <td>
                    <b>{l.statusLabel}</b>
                    <div>{l.decider.label}</div>
                    {l.decidedAt ? <div className="cr-ref">{l.decidedAt}</div> : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <div className="cr-missing">No leave requests overlap the period.</div>
        )}
        {r.holidays.length ? (
          <>
            <h3 className="cr-h3">Public holidays excluded from attendance</h3>
            <table className="cr-table">
              <thead>
                <tr><th>Reason</th><th>Date</th><th className="cr-pair">Reason</th><th>Date</th></tr>
              </thead>
              <tbody>
                {Array.from({ length: Math.ceil(r.holidays.length / 2) }, (_, i) => {
                  const left = r.holidays[i * 2]!;
                  const right = r.holidays[i * 2 + 1];
                  const when = (d: string) => dayLabel(d, { weekday: "short", day: "2-digit", month: "short", year: "numeric" });
                  return (
                    <tr key={left.day}>
                      <td>{left.name}</td>
                      <td className="nowrap">{when(left.day)}</td>
                      <td className="cr-pair">{right?.name ?? ""}</td>
                      <td className="nowrap">{right ? when(right.day) : ""}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </>
        ) : null}
      </Section>

      {/* 8. Meetings */}
      <Section n="8" title="Meetings" lead="Every meeting the intern was expected at in the period, as the meeting tracker recorded it (join time and time in the meeting's voice channel during its scheduled length).">
        {r.meetings.rows.length ? (
          <>
            <MeetingBar t={r.meetings.totals} />
            <table className="cr-table">
              <thead><tr><th>Ref</th><th>Meeting</th><th>Scheduled</th><th>Outcome</th><th>Joined</th><th className="r">Attended</th></tr></thead>
              <tbody>
                {r.meetings.rows.map((m) => (
                  <tr key={m.ref}>
                    <td className="nowrap cr-ref">{m.ref}</td>
                    <td>{m.title}{m.mandatory ? "" : <div className="cr-ref">optional</div>}</td>
                    <td>{m.at}</td>
                    <td>
                      <span className="cr-tag"><span className="cr-dot" style={{ background: MEETING_COLOR[m.status] ?? "#c9ced6" }} />{m.statusLabel}</span>
                      {m.note ? <div className="cr-ref">{m.note}</div> : null}
                    </td>
                    <td>{m.joined}</td>
                    <td className="r nowrap">{m.attended}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </>
        ) : (
          <div className="cr-missing">No meetings were recorded for the intern in the period.</div>
        )}
      </Section>

      {/* 9. Termination */}
      <Section n="9" title="Termination">
        {r.terminations.length ? (
          r.terminations.map((tm) => (
            <div key={tm.id} className="cr-warn">
              <div className="cr-warn-head">
                <span className="cr-warn-title">{tm.ref}</span>
                <span className="cr-ref">{tm.at}</span>
              </div>
              <dl className="cr-dl">
                <dt>Date</dt>
                <dd>{tm.at}</dd>
                <dt>Recorded ground</dt>
                <dd><div className="cr-quote">{tm.ground}</div></dd>
                <dt>Decided by</dt>
                <dd>{tm.decidedBy}</dd>
                <dt>Warning sequence</dt>
                <dd>
                  {tm.warnIds.length
                    ? tm.warnIds.map((id) => {
                        const w = r.warnings.rows.find((x) => x.id === id);
                        return <div key={id}>Warn #{id}{w ? `: issued ${w.issuedAt}; ${w.statusLabel}` : " (outside the period of this record)"}</div>;
                      })
                    : "The termination record cites no DIS warning ids (decided in EMS; see section 3)."}
                </dd>
                <dt>Removal</dt>
                <dd>{tm.removal}</dd>
                <dt>Notices</dt>
                <dd>{tm.notice}</dd>
              </dl>
            </div>
          ))
        ) : r.former ? (
          <p className="cr-p">No termination record is held in DIS. The intern is recorded as a former intern since {r.former.at}{r.former.reason ? `; recorded reason: "${r.former.reason}"` : ""}.</p>
        ) : (
          <div className="cr-missing">No termination is recorded. The internship is active.</div>
        )}
      </Section>

      <div className="cr-sign">
          Generated {r.generatedAt} by {r.generatedBy} at the request of {r.requestedBy}. Report id {r.reportId}. Digest {r.digest.slice(0, 16)}…
          <br />
          This is a computer-generated record and requires no signature. The digest identifies this copy of the record's data.
        </div>
    </article>
  );
}

function Field({ k, v, mono }: { k: string; v: string; mono?: boolean }) {
  return (
    <div>
      <div className="cr-k">{k}</div>
      <div className={`cr-v${mono ? " cr-mono" : ""}`}>{v}</div>
    </div>
  );
}
