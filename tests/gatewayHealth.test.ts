import { describe, it, expect } from "vitest";
import { gatewayReady } from "../src/lib/gatewayHealth.js";

const READY = 0; // discord.js Status.Ready
const now = 1_000_000_000;
const shard = (status: number, lastPingTimestamp: number, heartbeatInterval?: number) => ({ status, lastPingTimestamp, heartbeatInterval });

describe("gatewayReady", () => {
  it("is not ready with no shards", () => {
    expect(gatewayReady([], now)).toBe(false);
  });
  it("is ready when every shard is Ready and heartbeats are fresh", () => {
    expect(gatewayReady([shard(READY, now - 30_000), shard(READY, now - 10_000)], now)).toBe(true);
  });
  it("is not ready when any shard is not Ready", () => {
    expect(gatewayReady([shard(READY, now - 1000), shard(5, now - 1000)], now)).toBe(false);
  });
  it("treats a stale heartbeat as down (2 min when the interval is unknown)", () => {
    expect(gatewayReady([shard(READY, now - 121_000)], now)).toBe(false);
    expect(gatewayReady([shard(READY, now - 119_000)], now)).toBe(true);
  });
  it("uses 3 x the heartbeat interval when known", () => {
    expect(gatewayReady([shard(READY, now - 130_000, 41_250)], now)).toBe(false); // > 123.75 s
    expect(gatewayReady([shard(READY, now - 100_000, 41_250)], now)).toBe(true);
  });
  it("does not call a shard stale before its first heartbeat", () => {
    expect(gatewayReady([shard(READY, -1)], now)).toBe(true);
  });
});
