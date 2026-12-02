// A "ghost" ticket is an open/claimed row whose Discord channel was never
// created or no longer exists. Ghosts used to count toward the per-user open
// ticket cap forever, locking people out of new tickets.

export interface OpenTicketRow {
  id: number;
  channelId: string | null;
  createdAt: Date;
}

/** true = channel exists, false = Discord says it is gone, null = unknown (API error). */
export type ChannelState = (channelId: string) => Promise<boolean | null>;

/** Rows with no channel yet are left alone this long (a create may still be in flight). */
export const GHOST_GRACE_MS = 2 * 60 * 1000;

export async function findGhostTickets(
  rows: OpenTicketRow[],
  channelState: ChannelState,
  now: Date = new Date()
): Promise<number[]> {
  const ghosts: number[] = [];
  for (const row of rows) {
    if (!row.channelId) {
      if (now.getTime() - row.createdAt.getTime() >= GHOST_GRACE_MS) ghosts.push(row.id);
      continue;
    }
    // Only a definite "gone" closes a ticket; unknown errors keep it counted.
    if ((await channelState(row.channelId)) === false) ghosts.push(row.id);
  }
  return ghosts;
}
