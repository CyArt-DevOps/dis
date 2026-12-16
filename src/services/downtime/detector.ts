import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { logger } from "../../core/logger.js";
import { tzDateKey, tzDayStartUtc } from "../../lib/time.js";
import { bootGap, MIN_OUTAGE_MS } from "../../lib/downtimeMath.js";
import { reapplyRecent, recordWindow } from "./credit.js";

type AutoSource = "auto-boot" | "auto-gateway";
interface Pending { start: number; end: number; source: AutoSource }
interface State { at: string | null; pending: Pending[]; downSince: number | null; nightly: string | null }

const NIGHTLY_AFTER_MIN = 21 * 60; // 21:00 IST, after the 19:30 work-window end

export class DowntimeDetector {
  private state: State = { at: null, pending: [], downSince: null, nightly: null };
  private flushing = false;

  constructor(private readonly guildId: string, private readonly file: string) {}

  private load(): State {
    try {
      const raw = JSON.parse(readFileSync(this.file, "utf8")) as Partial<State>;
      return { at: raw.at ?? null, pending: Array.isArray(raw.pending) ? raw.pending : [], downSince: raw.downSince ?? null, nightly: raw.nightly ?? null };
    } catch {
      return { at: null, pending: [], downSince: null, nightly: null };
    }
  }

  private save(): void {
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      writeFileSync(this.file + ".tmp", JSON.stringify(this.state));
      renameSync(this.file + ".tmp", this.file);
    } catch (err) {
      logger.warn({ err }, "Heartbeat write failed");
    }
  }

  /** Call once at process start, before the DB is needed. */
  onBoot(now: Date): void {
    const prev = this.load();
    this.state = { ...prev, downSince: null };
    const gap = bootGap(prev.at ? new Date(prev.at) : null, now);
    if (gap) {
      this.state.pending.push({ ...gap, source: "auto-boot" });
      logger.warn({ from: new Date(gap.start), to: now }, "Bot was down: recording a downtime window");
    }
    this.state.at = now.toISOString();
    this.save();
  }

  markDown(at: Date): void {
    if (this.state.downSince === null) {
      this.state.downSince = at.getTime();
      this.save();
    }
  }

  markUp(at: Date): void {
    const since = this.state.downSince;
    if (since === null) return;
    this.state.downSince = null;
    if (at.getTime() - since >= MIN_OUTAGE_MS) {
      this.state.pending.push({ start: since, end: at.getTime(), source: "auto-gateway" });
      logger.warn({ from: new Date(since), to: at }, "Discord gateway was down: recording a downtime window");
    }
    this.save();
  }

  /** Save pending windows to the DB; keep the ones that fail for the next try. */
  async flush(): Promise<void> {
    if (this.flushing) return;
    this.flushing = true;
    try {
      // Work on a snapshot: markUp() may push new windows while recordWindow awaits.
      const batch = [...this.state.pending];
      const keep: Pending[] = [];
      for (const p of batch) {
        try {
          await recordWindow(this.guildId, { start: p.start, end: p.end }, p.source);
        } catch (err) {
          logger.warn({ err }, "Saving a downtime window failed; will retry");
          keep.push(p);
        }
      }
      this.state.pending = [...keep, ...this.state.pending.filter((p) => !batch.includes(p))];
      this.save();
    } finally {
      this.flushing = false;
    }
  }

  /** Every 60 s: heartbeat, gateway state, flush, nightly re-apply. */
  async tick(now: Date, gatewayReady: boolean): Promise<void> {
    this.state.at = now.toISOString();
    if (gatewayReady) this.markUp(now);
    else this.markDown(new Date(now.getTime() - 60_000));
    this.save();
    if (this.state.pending.length) await this.flush();
    const today = tzDateKey(now);
    const minutes = Math.floor((now.getTime() - tzDayStartUtc(today).getTime()) / 60_000);
    if (minutes >= NIGHTLY_AFTER_MIN && this.state.nightly !== today && gatewayReady) {
      this.state.nightly = today;
      this.save();
      try {
        const n = await reapplyRecent(this.guildId, 2);
        logger.info({ windows: n }, "Nightly downtime credit re-apply done");
      } catch (err) {
        logger.warn({ err }, "Nightly downtime re-apply failed");
      }
    }
  }

  /** On clean shutdown: last heartbeat so the next boot measures from here. */
  onShutdown(now: Date): void {
    this.state.at = now.toISOString();
    this.save();
  }
}
