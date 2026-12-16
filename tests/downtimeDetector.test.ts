import { describe, it, expect, vi, beforeEach } from "vitest";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

vi.mock("../src/core/logger.js", () => ({ logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() } }));
const recordWindow = vi.fn();
const reapplyRecent = vi.fn();
vi.mock("../src/services/downtime/credit.js", () => ({ recordWindow, reapplyRecent }));

const { DowntimeDetector } = await import("../src/services/downtime/detector.js");

let file: string;
beforeEach(() => {
  file = join(mkdtempSync(join(tmpdir(), "hb-")), "heartbeat.json");
  recordWindow.mockReset().mockResolvedValue(1);
  reapplyRecent.mockReset().mockResolvedValue(0);
});

const T = (iso: string) => new Date(iso);

describe("boot", () => {
  it("records the gap since the last heartbeat as auto-boot", async () => {
    writeFileSync(file, JSON.stringify({ at: "2026-12-15T13:50:01Z", pending: [], downSince: null, nightly: null }));
    const d = new DowntimeDetector("g1", file);
    d.onBoot(T("2026-12-15T18:57:10Z"));
    d.onReady(T("2026-12-15T18:57:10Z"));
    await d.flush();
    expect(recordWindow).toHaveBeenCalledWith("g1", { start: T("2026-12-15T13:50:01Z").getTime(), end: T("2026-12-15T18:57:10Z").getTime() }, "auto-boot");
  });
  it("ends the boot window when the bot is ready, not at process start", async () => {
    writeFileSync(file, JSON.stringify({ at: "2026-12-15T13:50:01Z", pending: [], downSince: null, nightly: null }));
    const d = new DowntimeDetector("g1", file);
    d.onBoot(T("2026-12-15T18:57:10Z"));
    expect(JSON.parse(readFileSync(file, "utf8")).at).toBe("2026-12-15T13:50:01Z"); // onBoot does not move `at`
    d.onReady(T("2026-12-15T19:00:10Z"));
    await d.flush();
    expect(recordWindow).toHaveBeenCalledWith("g1", { start: T("2026-12-15T13:50:01Z").getTime(), end: T("2026-12-15T19:00:10Z").getTime() }, "auto-boot");
    const saved = JSON.parse(readFileSync(file, "utf8"));
    expect(saved.at).toBe("2026-12-15T19:00:10.000Z");
    expect(saved.bootGapStart).toBeNull();
  });
  it("keeps the earlier start when the process restarts before it was ready", async () => {
    writeFileSync(file, JSON.stringify({ at: "2026-12-15T13:50:01Z", pending: [], downSince: null, nightly: null }));
    const d1 = new DowntimeDetector("g1", file);
    d1.onBoot(T("2026-12-15T18:57:10Z"));
    d1.onShutdown(T("2026-12-15T18:58:00Z")); // before ready: must not overwrite `at`
    const d2 = new DowntimeDetector("g1", file);
    d2.onBoot(T("2026-12-15T18:59:00Z"));
    d2.onReady(T("2026-12-15T19:00:00Z"));
    await d2.flush();
    expect(recordWindow).toHaveBeenCalledWith("g1", { start: T("2026-12-15T13:50:01Z").getTime(), end: T("2026-12-15T19:00:00Z").getTime() }, "auto-boot");
  });
  it("ignores a short restart and a missing file", async () => {
    writeFileSync(file, JSON.stringify({ at: "2026-12-15T13:50:01Z", pending: [], downSince: null, nightly: null }));
    const d = new DowntimeDetector("g1", file);
    d.onBoot(T("2026-12-15T13:50:20Z"));
    d.onReady(T("2026-12-15T13:50:31Z"));
    await d.flush();
    const d2 = new DowntimeDetector("g1", join(file, "..", "none.json"));
    d2.onBoot(T("2026-12-15T13:51:00Z"));
    d2.onReady(T("2026-12-15T13:51:30Z"));
    await d2.flush();
    expect(recordWindow).not.toHaveBeenCalled();
  });
});

describe("onBoot with a gateway outage in progress", () => {
  it("keeps the outage that was open when the process died", async () => {
    const down = T("2026-12-15T07:22:55Z").getTime();
    writeFileSync(file, JSON.stringify({ at: "2026-12-15T07:40:00Z", pending: [], downSince: down, nightly: null }));
    const d = new DowntimeDetector("g1", file);
    d.onBoot(T("2026-12-15T07:41:00Z"));
    d.onReady(T("2026-12-15T07:41:20Z"));
    await d.flush();
    expect(recordWindow).toHaveBeenCalledWith("g1", { start: down, end: T("2026-12-15T07:41:00Z").getTime() }, "auto-gateway");
  });
  it("ignores an open outage shorter than 3 minutes", async () => {
    writeFileSync(file, JSON.stringify({ at: "2026-12-15T07:40:00Z", pending: [], downSince: T("2026-12-15T07:39:00Z").getTime(), nightly: null }));
    const d = new DowntimeDetector("g1", file);
    d.onBoot(T("2026-12-15T07:40:30Z"));
    d.onReady(T("2026-12-15T07:40:40Z"));
    await d.flush();
    expect(recordWindow).not.toHaveBeenCalled();
  });
});

describe("load drops bad pending entries", () => {
  it("keeps only finite start<end entries", async () => {
    writeFileSync(file, JSON.stringify({ at: null, pending: [
      { start: "x", end: 5, source: "auto-boot" }, { start: 10, end: 10, source: "auto-boot" }, { start: 20, end: 5, source: "auto-gateway" },
      null, { start: 1_000, end: 400_000, source: "auto-gateway" },
    ], downSince: null, nightly: null }));
    const d = new DowntimeDetector("g1", file);
    d.onBoot(T("2026-12-15T07:40:30Z"));
    await d.flush();
    expect(recordWindow).toHaveBeenCalledTimes(1);
    expect(recordWindow).toHaveBeenCalledWith("g1", { start: 1_000, end: 400_000 }, "auto-gateway");
  });
});

describe("onBoot keeps pending from a previous process", () => {
  it("does not drop an unsaved window left in the file, and saves it", async () => {
    const start = T("2026-12-15T07:22:55Z").getTime();
    const end = T("2026-12-15T08:39:55Z").getTime();
    writeFileSync(file, JSON.stringify({ at: "2026-12-15T08:40:00Z", pending: [{ start, end, source: "auto-gateway" }], downSince: null, nightly: null }));
    const d = new DowntimeDetector("g1", file);
    d.onBoot(T("2026-12-15T08:40:30Z"));
    expect(JSON.parse(readFileSync(file, "utf8")).pending).toHaveLength(1);
    await d.flush();
    expect(recordWindow).toHaveBeenCalledWith("g1", { start, end }, "auto-gateway");
  });
});

describe("flush while a window arrives", () => {
  it("does not lose a window pushed during an in-flight save", async () => {
    let release!: () => void;
    recordWindow.mockImplementationOnce(() => new Promise<number>((r) => { release = () => r(1); }));
    const d = new DowntimeDetector("g1", file);
    d.onBoot(T("2026-12-15T07:00:00Z"));
    d.markDown(T("2026-12-15T07:22:55Z"));
    d.markUp(T("2026-12-15T07:40:00Z"));
    const f = d.flush();
    d.markDown(T("2026-12-15T09:00:00Z"));
    d.markUp(T("2026-12-15T09:10:00Z"));
    release();
    await f;
    expect(JSON.parse(readFileSync(file, "utf8")).pending).toHaveLength(1);
  });
});

describe("gateway", () => {
  it("records a drop of 3+ minutes when the gateway comes back", async () => {
    const d = new DowntimeDetector("g1", file);
    d.onBoot(T("2026-12-15T07:00:00Z"));
    d.markDown(T("2026-12-15T07:22:55Z"));
    d.markUp(T("2026-12-15T08:39:55Z"));
    await d.flush();
    expect(recordWindow).toHaveBeenCalledWith("g1", { start: T("2026-12-15T07:22:55Z").getTime(), end: T("2026-12-15T08:39:55Z").getTime() }, "auto-gateway");
  });
  it("ignores a short drop", async () => {
    const d = new DowntimeDetector("g1", file);
    d.onBoot(T("2026-12-15T07:00:00Z"));
    d.markDown(T("2026-12-15T07:22:55Z"));
    d.markUp(T("2026-12-15T07:23:05Z"));
    await d.flush();
    expect(recordWindow).not.toHaveBeenCalled();
  });
});

describe("pending survives a DB outage", () => {
  it("keeps a window that failed to save and saves it on the next flush", async () => {
    recordWindow.mockRejectedValueOnce(new Error("db down"));
    const d = new DowntimeDetector("g1", file);
    d.onBoot(T("2026-12-15T07:00:00Z"));
    d.markDown(T("2026-12-15T07:22:55Z"));
    d.markUp(T("2026-12-15T08:39:55Z"));
    await d.flush();
    expect(JSON.parse(readFileSync(file, "utf8")).pending).toHaveLength(1);
    await d.flush();
    expect(recordWindow).toHaveBeenCalledTimes(2);
    expect(JSON.parse(readFileSync(file, "utf8")).pending).toHaveLength(0);
  });
});

describe("tick", () => {
  it("writes the heartbeat and marks down when the gateway is not ready", async () => {
    const d = new DowntimeDetector("g1", file);
    d.onBoot(T("2026-12-15T07:00:00Z"));
    d.onReady(T("2026-12-15T07:00:10Z"));
    await d.tick(T("2026-12-15T07:30:00Z"), false);
    const saved = JSON.parse(readFileSync(file, "utf8"));
    expect(saved.at).toBe("2026-12-15T07:30:00.000Z");
    expect(saved.downSince).toBe(T("2026-12-15T07:29:00Z").getTime());
  });
  it("runs the nightly re-apply once after 21:00 IST", async () => {
    const d = new DowntimeDetector("g1", file);
    d.onBoot(T("2026-12-15T15:00:00Z"));
    d.onReady(T("2026-12-15T15:00:10Z"));
    await d.tick(T("2026-12-15T15:31:00Z"), true); // 21:01 IST
    await d.tick(T("2026-12-15T15:32:00Z"), true);
    expect(reapplyRecent).toHaveBeenCalledTimes(1);
    expect(reapplyRecent).toHaveBeenCalledWith("g1", 2);
  });
  it("marks the night done only after the re-apply succeeded; retries at most every 10 min", async () => {
    reapplyRecent.mockRejectedValueOnce(new Error("db down"));
    const d = new DowntimeDetector("g1", file);
    d.onBoot(T("2026-12-15T15:00:00Z"));
    d.onReady(T("2026-12-15T15:00:10Z"));
    await d.tick(T("2026-12-15T15:31:00Z"), true); // fails
    expect(JSON.parse(readFileSync(file, "utf8")).nightly).toBeNull();
    await d.tick(T("2026-12-15T15:35:00Z"), true); // < 10 min later: no retry
    expect(reapplyRecent).toHaveBeenCalledTimes(1);
    await d.tick(T("2026-12-15T15:42:00Z"), true); // retry, succeeds
    expect(reapplyRecent).toHaveBeenCalledTimes(2);
    expect(JSON.parse(readFileSync(file, "utf8")).nightly).toBe("2026-12-15");
    await d.tick(T("2026-12-15T15:55:00Z"), true);
    expect(reapplyRecent).toHaveBeenCalledTimes(2);
  });
  it("does not write the heartbeat before ready", async () => {
    writeFileSync(file, JSON.stringify({ at: "2026-12-15T07:00:00Z", pending: [], downSince: null, nightly: null }));
    const d = new DowntimeDetector("g1", file);
    d.onBoot(T("2026-12-15T07:00:30Z"));
    d.onShutdown(T("2026-12-15T07:00:40Z"));
    expect(JSON.parse(readFileSync(file, "utf8")).at).toBe("2026-12-15T07:00:00Z");
  });
});
