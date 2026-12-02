// A "ghost" ticket is an open/claimed row whose Discord channel was never
// created or no longer exists. Ghosts used to count toward the per-user open
// ticket cap forever, locking people out of new tickets.
/** Rows with no channel yet are left alone this long (a create may still be in flight). */
export const GHOST_GRACE_MS = 2 * 60 * 1000;
export async function findGhostTickets(rows, channelState, now = new Date()) {
    const ghosts = [];
    for (const row of rows) {
        if (!row.channelId) {
            if (now.getTime() - row.createdAt.getTime() >= GHOST_GRACE_MS)
                ghosts.push(row.id);
            continue;
        }
        // Only a definite "gone" closes a ticket; unknown errors keep it counted.
        if ((await channelState(row.channelId)) === false)
            ghosts.push(row.id);
    }
    return ghosts;
}
//# sourceMappingURL=ticketGhosts.js.map