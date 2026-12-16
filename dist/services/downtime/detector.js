import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { logger } from "../../core/logger.js";
import { tzDateKey, tzDayStartUtc } from "../../lib/time.js";
import { MIN_OUTAGE_MS } from "../../lib/downtimeMath.js";
import { reapplyRecent, recordWindow } from "./credit.js";
const NIGHTLY_RETRY_MS = 10 * 60_000;
const finite = (n) => typeof n === "number" && Number.isFinite(n);
const NIGHTLY_AFTER_MIN = 21 * 60; // 21:00 IST, after the 19:30 work-window end
export class DowntimeDetector {
    guildId;
    file;
    state = { at: null, pending: [], downSince: null, nightly: null, bootGapStart: null };
    flushing = false;
    ready = false;
    nightlyTriedAt = 0;
    constructor(guildId, file) {
        this.guildId = guildId;
        this.file = file;
    }
    load() {
        try {
            const raw = JSON.parse(readFileSync(this.file, "utf8"));
            const pending = (Array.isArray(raw.pending) ? raw.pending : []).filter((p) => !!p && finite(p.start) && finite(p.end) && p.end > p.start);
            return {
                at: raw.at ?? null, pending,
                downSince: finite(raw.downSince) ? raw.downSince : null,
                nightly: raw.nightly ?? null,
                bootGapStart: finite(raw.bootGapStart) ? raw.bootGapStart : null,
            };
        }
        catch {
            return { at: null, pending: [], downSince: null, nightly: null, bootGapStart: null };
        }
    }
    save() {
        try {
            mkdirSync(dirname(this.file), { recursive: true });
            writeFileSync(this.file + ".tmp", JSON.stringify(this.state));
            renameSync(this.file + ".tmp", this.file);
        }
        catch (err) {
            logger.warn({ err }, "Heartbeat write failed");
        }
    }
    /**
     * Call once at process start, before the DB is needed. Remembers where the
     * downtime began; the window ends in onReady(), when the bot is really back.
     * Does not move the heartbeat, so a restart before ready keeps the earlier start.
     */
    onBoot(now) {
        const prev = this.load();
        this.state = { ...prev, downSince: null };
        // A gateway outage that was still open when the process died is not lost.
        if (prev.downSince !== null) {
            const end = Math.max(prev.at ? Date.parse(prev.at) || 0 : 0, now.getTime());
            if (end - prev.downSince >= MIN_OUTAGE_MS) {
                this.state.pending.push({ start: prev.downSince, end, source: "auto-gateway" });
                logger.warn({ from: new Date(prev.downSince), to: new Date(end) }, "Discord gateway was down when the bot stopped: recording a downtime window");
            }
        }
        if (prev.bootGapStart === null && prev.at) {
            const t = Date.parse(prev.at);
            if (Number.isFinite(t))
                this.state.bootGapStart = t;
        }
        this.save();
    }
    /** First ClientReady: the bot is back. Closes the boot window and starts the heartbeat. */
    onReady(now) {
        const start = this.state.bootGapStart;
        if (start !== null && now.getTime() - start >= MIN_OUTAGE_MS) {
            this.state.pending.push({ start, end: now.getTime(), source: "auto-boot" });
            logger.warn({ from: new Date(start), to: now }, "Bot was down: recording a downtime window");
        }
        this.state.bootGapStart = null;
        this.ready = true;
        this.state.at = now.toISOString();
        this.save();
    }
    markDown(at) {
        if (this.state.downSince === null) {
            this.state.downSince = at.getTime();
            this.save();
        }
    }
    markUp(at) {
        const since = this.state.downSince;
        if (since === null)
            return;
        this.state.downSince = null;
        if (at.getTime() - since >= MIN_OUTAGE_MS) {
            this.state.pending.push({ start: since, end: at.getTime(), source: "auto-gateway" });
            logger.warn({ from: new Date(since), to: at }, "Discord gateway was down: recording a downtime window");
        }
        this.save();
    }
    /** Save pending windows to the DB; keep the ones that fail for the next try. */
    async flush() {
        if (this.flushing)
            return;
        this.flushing = true;
        try {
            // Work on a snapshot: markUp() may push new windows while recordWindow awaits.
            const batch = [...this.state.pending];
            const keep = [];
            for (const p of batch) {
                try {
                    await recordWindow(this.guildId, { start: p.start, end: p.end }, p.source);
                }
                catch (err) {
                    logger.warn({ err }, "Saving a downtime window failed; will retry");
                    keep.push(p);
                }
            }
            this.state.pending = [...keep, ...this.state.pending.filter((p) => !batch.includes(p))];
            this.save();
        }
        finally {
            this.flushing = false;
        }
    }
    /** Every 60 s: heartbeat, gateway state, flush, nightly re-apply. */
    async tick(now, gatewayReady) {
        if (this.ready)
            this.state.at = now.toISOString();
        if (gatewayReady)
            this.markUp(now);
        else
            this.markDown(new Date(now.getTime() - 60_000));
        this.save();
        if (this.state.pending.length)
            await this.flush();
        const today = tzDateKey(now);
        const minutes = Math.floor((now.getTime() - tzDayStartUtc(today).getTime()) / 60_000);
        if (minutes >= NIGHTLY_AFTER_MIN && this.state.nightly !== today && gatewayReady && now.getTime() - this.nightlyTriedAt >= NIGHTLY_RETRY_MS) {
            this.nightlyTriedAt = now.getTime();
            try {
                const n = await reapplyRecent(this.guildId, 2);
                this.state.nightly = today;
                this.save();
                logger.info({ windows: n }, "Nightly downtime credit re-apply done");
            }
            catch (err) {
                logger.warn({ err }, "Nightly downtime re-apply failed; will retry");
            }
        }
    }
    /** On clean shutdown: last heartbeat so the next boot measures from here. */
    onShutdown(now) {
        if (!this.ready)
            return;
        this.state.at = now.toISOString();
        this.save();
    }
}
//# sourceMappingURL=detector.js.map