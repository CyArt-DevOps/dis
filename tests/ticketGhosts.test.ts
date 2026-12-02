import { describe, it, expect } from "vitest";
import { findGhostTickets, GHOST_GRACE_MS } from "../src/services/ticketGhosts.js";

const now = new Date("2026-12-02T08:00:00Z");
const old = new Date(now.getTime() - GHOST_GRACE_MS - 1000);
const fresh = new Date(now.getTime() - 10_000);

describe("findGhostTickets", () => {
  it("flags old rows with no channel and rows whose channel is gone", async () => {
    const states: Record<string, boolean | null> = { live: true, gone: false, err: null };
    const ids = await findGhostTickets(
      [
        { id: 1, channelId: null, createdAt: old },
        { id: 2, channelId: "live", createdAt: old },
        { id: 3, channelId: "gone", createdAt: old },
        { id: 4, channelId: "err", createdAt: old },
      ],
      async (c) => states[c],
      now
    );
    expect(ids).toEqual([1, 3]);
  });

  it("keeps a brand-new row with no channel (create still in flight)", async () => {
    const ids = await findGhostTickets([{ id: 9, channelId: null, createdAt: fresh }], async () => true, now);
    expect(ids).toEqual([]);
  });

  it("does not look up channels for rows without one", async () => {
    let calls = 0;
    await findGhostTickets([{ id: 1, channelId: null, createdAt: old }], async () => { calls++; return true; }, now);
    expect(calls).toBe(0);
  });
});
