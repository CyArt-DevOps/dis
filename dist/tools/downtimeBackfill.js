/**
 * One-off: credit interns for the 2026-12-15 outages (spec 2026-12-16), from the box journal.
 *
 *   node dist/tools/downtimeBackfill.js           dry run: per-window and per-intern totals, CSV in data/backups/
 *   node dist/tools/downtimeBackfill.js --apply   stores the windows (source "backfill") and adds the credit
 *
 * DB only (no Discord login). Safe to re-run with --apply: a live window that overlaps one of these (any source) is re-applied, not duplicated.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { env } from "../config/env.js";
import { prisma } from "../core/db.js";
import { applyWindow, computeCredits, findOverlappingWindow, recordWindow } from "../services/downtime/credit.js";
const WINDOWS = [
    { start: "2026-12-15T05:04:54Z", end: "2026-12-15T05:20:02Z", note: "Wi-Fi down 10:34–10:50 IST (before work hours)" },
    { start: "2026-12-15T06:16:44Z", end: "2026-12-15T06:20:21Z", note: "Wi-Fi down 11:46–11:50 IST" },
    { start: "2026-12-15T07:22:55Z", end: "2026-12-15T08:39:55Z", note: "Wi-Fi down 12:52–14:09 IST" },
    { start: "2026-12-15T09:26:01Z", end: "2026-12-15T09:29:46Z", note: "Wi-Fi down 14:56–14:59 IST" },
    { start: "2026-12-15T13:50:01Z", end: "2026-12-15T18:57:10Z", note: "Box lost power 19:20 IST → back 00:27 IST 16 Dec" },
];
const apply = process.argv.includes("--apply");
const guildId = env.DISCORD_GUILD_ID;
async function main() {
    const perIntern = new Map();
    for (const w of WINDOWS) {
        const span = { start: Date.parse(w.start), end: Date.parse(w.end) };
        const rows = await computeCredits(guildId, span);
        const total = rows.reduce((n, r) => n + r.seconds, 0);
        console.log(`${w.note}: ${rows.length} interns, ${(total / 3600).toFixed(1)} h total`);
        for (const r of rows)
            perIntern.set(r.userId, (perIntern.get(r.userId) ?? 0) + r.seconds);
        if (apply) {
            // Any live window that overlaps (whatever its source) is re-applied, never doubled.
            const existing = await findOverlappingWindow(guildId, span);
            if (existing)
                await applyWindow(existing.id);
            else
                await recordWindow(guildId, span, "backfill", w.note, "backfill 2026-12-16");
        }
    }
    const names = await prisma.member.findMany({ where: { guildId, id: { in: [...perIntern.keys()] } }, select: { id: true, fullName: true, tag: true, project: true } });
    const by = new Map(names.map((n) => [n.id, n]));
    const lines = ["userId,name,project,creditMinutes"];
    for (const [id, s] of [...perIntern].sort((a, b) => b[1] - a[1])) {
        const n = by.get(id);
        lines.push([id, JSON.stringify(n?.fullName ?? n?.tag ?? ""), JSON.stringify(n?.project ?? ""), Math.round(s / 60)].join(","));
    }
    mkdirSync(resolve("data/backups"), { recursive: true });
    const file = resolve(`data/backups/downtime-backfill-2026-12-15-${apply ? "applied" : "dryrun"}-${Date.now()}.csv`);
    writeFileSync(file, lines.join("\n"));
    const mins = [...perIntern.values()].map((s) => s / 60);
    console.log(`${apply ? "APPLIED" : "DRY RUN"}: ${perIntern.size} interns, median ${mins.sort((a, b) => a - b)[Math.floor(mins.length / 2)]?.toFixed(0) ?? 0} min, file ${file}`);
}
main()
    .catch((err) => { console.error(err); process.exitCode = 1; })
    .finally(() => prisma.$disconnect());
//# sourceMappingURL=downtimeBackfill.js.map