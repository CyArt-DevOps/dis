import { Status } from "discord.js";

/** The bits of a discord.js WebSocketShard the health check reads. */
export interface ShardLike { status: number; lastPingTimestamp: number; heartbeatInterval?: number }

const UNKNOWN_INTERVAL_STALE_MS = 2 * 60_000;

/**
 * Is the Discord gateway really up? client.ws.status never leaves Ready once
 * connected (discord.js 14), so look at each shard and at its last heartbeat ack:
 * no ack for 3 heartbeat intervals (2 min when unknown) counts as down.
 */
export function gatewayReady(shards: Iterable<ShardLike>, now: number): boolean {
  const list = [...shards];
  if (!list.length) return false;
  return list.every((s) => {
    if (s.status !== Status.Ready) return false;
    if (!(s.lastPingTimestamp > 0)) return true; // no heartbeat yet since (re)connect
    const limit = s.heartbeatInterval && s.heartbeatInterval > 0 ? 3 * s.heartbeatInterval : UNKNOWN_INTERVAL_STALE_MS;
    return now - s.lastPingTimestamp <= limit;
  });
}
