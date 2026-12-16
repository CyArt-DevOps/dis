import { useEffect, useState } from "react";
import { useHr, useHrPost } from "../lib/hr";
import { hm } from "../api";
import { Button, Card, CardHeader, Empty, ErrorNote, PageHeader, Skeleton } from "../components/ui";

interface WindowRow {
  id: number; startAt: string; endAt: string | null; source: string; note: string | null;
  seconds: number | null; inWindowSeconds: number; interns: number; creditedSeconds: number;
  updatedBy: string | null;
}
interface CreditRow { userId: string; name: string; project: string | null; day: string; seconds: number }

const IST = "Asia/Kolkata";
const when = (iso: string) => new Date(iso).toLocaleString("en-IN", { timeZone: IST, day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
/** ISO → value for <input type="datetime-local"> in IST. */
const toLocalInput = (iso: string) => new Date(new Date(iso).getTime() + 330 * 60_000).toISOString().slice(0, 16);
/** <input type="datetime-local"> value (IST) → ISO. */
const fromLocalInput = (v: string) => new Date(`${v}:00+05:30`).toISOString();
const SOURCE: Record<string, string> = { "auto-boot": "Box was off", "auto-gateway": "Internet drop", manual: "Added by HR", backfill: "Backfill" };

/** Prod outages and the voice time each gave interns. Editing recalculates credit. */
export function DowntimePage() {
  const { session } = useHr();
  const hp = useHrPost();
  const [rows, setRows] = useState<WindowRow[] | null>(null);
  const [open, setOpen] = useState<{ id: number; credits: CreditRow[] | null } | null>(null);
  const [form, setForm] = useState<{ id?: number; start: string; end: string; note: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = async () => {
    setError(null);
    setBusy(true);
    try {
      setRows(await hp<WindowRow[]>("/api/downtime/list", {}, "View downtime"));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    if (session && rows === null && !busy) void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session]);

  const toggle = async (id: number) => {
    if (open?.id === id) return setOpen(null);
    setOpen({ id, credits: null });
    try {
      setOpen({ id, credits: await hp<CreditRow[]>("/api/downtime/detail", { id }, "View downtime credit") });
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const save = async () => {
    if (!form) return;
    setError(null);
    if (!Number.isFinite(new Date(`${form.start}:00+05:30`).getTime()) || !Number.isFinite(new Date(`${form.end}:00+05:30`).getTime())) {
      setError("Pick a start and end time.");
      return;
    }
    setBusy(true);
    try {
      const out = await hp<{ interns: number; seconds: number }>(
        "/api/downtime/save",
        { id: form.id, start: fromLocalInput(form.start), end: fromLocalInput(form.end), note: form.note },
        form.id ? "Edit a downtime window" : "Add a downtime window"
      );
      setNotice(`Saved. Credited ${out.interns} interns, ${hm(out.seconds)} in total.`);
      setForm(null);
      setOpen(null);
      await load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const remove = async (r: WindowRow) => {
    if (!confirm(`Delete the window from ${when(r.startAt)}? Its credit (${hm(r.creditedSeconds)} across ${r.interns} interns) is taken back.`)) return;
    setBusy(true);
    try {
      await hp("/api/downtime/delete", { id: r.id }, "Delete a downtime window");
      setNotice("Deleted. Credit taken back.");
      await load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-6">
      <PageHeader
        title="Downtime"
        description="When our system was down, interns get that time added to their voice hours (11:30–19:30 IST on working days, not on leave), and the 14:00 join cutoff moves later. Outages are recorded automatically; fix or add one here."
      />
      {error ? <ErrorNote message={error} /> : null}
      {notice ? <p className="text-sm text-fg">{notice}</p> : null}

      {rows === null ? (
        <Card>
          <div className="flex flex-col items-start gap-3 p-5 sm:flex-row sm:items-center sm:justify-between">
            <p className="text-sm text-muted">Changes here change interns' hours. Verify as HR to continue.</p>
            <Button variant="primary" disabled={busy} onClick={load}>{busy ? "Loading…" : "Verify and view"}</Button>
          </div>
        </Card>
      ) : (
        <Card className="min-w-0">
          <CardHeader
            title="Outages"
            subtitle="Latest first"
            action={<Button onClick={() => setForm({ start: "", end: "", note: "" })} disabled={busy}>Add window</Button>}
          />
          {form ? (
            <div className="grid gap-3 border-t border-line p-5 sm:grid-cols-4">
              <label className="text-sm">Start (IST)<input type="datetime-local" className="mt-1 w-full rounded border border-line bg-transparent p-2" value={form.start} onChange={(e) => setForm({ ...form, start: e.target.value })} /></label>
              <label className="text-sm">End (IST)<input type="datetime-local" className="mt-1 w-full rounded border border-line bg-transparent p-2" value={form.end} onChange={(e) => setForm({ ...form, end: e.target.value })} /></label>
              <label className="text-sm sm:col-span-2">Note<input className="mt-1 w-full rounded border border-line bg-transparent p-2" value={form.note} maxLength={500} onChange={(e) => setForm({ ...form, note: e.target.value })} /></label>
              <div className="flex gap-2 sm:col-span-4">
                <Button variant="primary" disabled={busy || !form.start || !form.end} onClick={save}>{busy ? "Saving…" : "Save and recalculate"}</Button>
                <Button onClick={() => setForm(null)} disabled={busy}>Cancel</Button>
              </div>
            </div>
          ) : null}
          <div className="mt-3 border-t border-line">
            {busy && !rows.length ? (
              <div className="space-y-2 p-5">{Array.from({ length: 3 }, (_, k) => <Skeleton key={k} className="h-10" />)}</div>
            ) : rows.length === 0 ? (
              <Empty>No downtime recorded.</Empty>
            ) : (
              <ul className="divide-y divide-line">
                {rows.map((r) => (
                  <li key={r.id} className="px-5 py-3">
                    <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                      <button className="min-w-0 text-left" onClick={() => toggle(r.id)}>
                        <div className="font-medium text-fg">
                          {when(r.startAt)} – {r.endAt ? when(r.endAt) : "still down"} · {r.seconds !== null ? hm(r.seconds) : "open"}
                        </div>
                        <div className="text-xs text-dim">
                          {SOURCE[r.source] ?? r.source} · {hm(r.inWindowSeconds)} in work hours · {r.interns} interns credited, {hm(r.creditedSeconds)} total
                          {r.note ? ` · ${r.note}` : ""}{r.updatedBy ? ` · by ${r.updatedBy}` : ""}
                        </div>
                      </button>
                      <div className="flex gap-2">
                        <Button size="sm" disabled={busy || !r.endAt} onClick={() => setForm({ id: r.id, start: toLocalInput(r.startAt), end: toLocalInput(r.endAt!), note: r.note ?? "" })}>Edit</Button>
                        <Button size="sm" disabled={busy} onClick={() => remove(r)}>Delete</Button>
                      </div>
                    </div>
                    {open?.id === r.id ? (
                      open.credits === null ? <Skeleton className="mt-2 h-8" /> : open.credits.length === 0 ? (
                        <p className="mt-2 text-xs text-dim">No credit: the outage was outside work hours, on a holiday, or everyone was on leave or in voice.</p>
                      ) : (
                        <table className="mt-2 w-full text-xs">
                          <thead><tr className="text-left text-dim"><th>Intern</th><th>Project</th><th>Day</th><th className="text-right">Credit</th></tr></thead>
                          <tbody>{open.credits.map((c) => (
                            <tr key={c.userId + c.day}><td>{c.name}</td><td>{c.project ?? "—"}</td><td>{c.day}</td><td className="text-right">{hm(c.seconds)}</td></tr>
                          ))}</tbody>
                        </table>
                      )
                    ) : null}
                  </li>
                ))}
              </ul>
            )}
          </div>
        </Card>
      )}
    </div>
  );
}
