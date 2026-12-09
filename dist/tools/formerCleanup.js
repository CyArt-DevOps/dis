/**
 * One-off clean-up for projects dissolved before dissolve kicked members.
 *
 *   node dist/tools/formerCleanup.js                          dry run: lists old projects and what would happen
 *   node dist/tools/formerCleanup.js --apply --projects "A,B" kicks, marks Former Intern, closes their tickets
 *
 * Opens its own short gateway session (the running bot is not touched) and exits when done.
 * EMS is not told here: archive those projects / block logins in EMS separately if needed.
 */
import { writeFileSync, mkdirSync } from "node:fs";
import { Events } from "discord.js";
import { resolve } from "node:path";
import { env } from "../config/env.js";
import { org } from "../config/loader.js";
import { prisma } from "../core/db.js";
import { createClient } from "../core/client.js";
import { isStaff } from "../lib/rbac.js";
import { planLeftovers } from "../lib/formerCleanup.js";
import { roleNamesOf } from "../services/projectMgmt.js";
import { closeTicketsOf } from "../services/tickets.js";
const args = process.argv.slice(2);
const apply = args.includes("--apply");
const projArg = args[args.indexOf("--projects") + 1];
const only = new Set(args.includes("--projects") && projArg ? projArg.split(",").map((s) => s.trim()).filter(Boolean) : []);
if (apply && !only.size) {
    console.error("--apply needs --projects \"Old A,Old B\" (names exactly as the dry run prints them).");
    process.exit(2);
}
const client = createClient();
await client.login(env.DISCORD_TOKEN);
await new Promise((r) => (client.isReady() ? r() : client.once(Events.ClientReady, () => r())));
try {
    const guild = await client.guilds.fetch(env.DISCORD_GUILD_ID);
    const all = await guild.members.fetch();
    const inGuild = new Map();
    for (const gm of all.values())
        inGuild.set(gm.id, { bot: gm.user.bot, staff: isStaff(gm), roleNames: [...gm.roles.cache.values()].map((r) => r.name), tag: gm.user.tag });
    const rows = await prisma.member.findMany({
        where: { guildId: guild.id, status: { not: "former" }, project: { not: null } },
        select: { id: true, project: true },
    });
    const currentRoles = new Set(org.projects.flatMap((p) => roleNamesOf(p)));
    const plan = planLeftovers(rows, org.projects, currentRoles, inGuild, only);
    const byProject = new Map();
    for (const a of plan) {
        const c = byProject.get(a.project) ?? { kick: 0, former: 0, skip: 0 };
        c[a.action]++;
        byProject.set(a.project, c);
    }
    const ids = plan.filter((a) => a.action !== "skip").map((a) => a.id);
    const openTickets = ids.length
        ? await prisma.ticket.count({ where: { guildId: guild.id, openerId: { in: ids }, status: { not: "closed" } } })
        : 0;
    console.log(`Current projects: ${org.projects.map((p) => p.name).join(", ")}`);
    console.log("Old project (Member.project) | kick (still in server) | mark former (already left) | skipped");
    for (const [name, c] of [...byProject].sort())
        console.log(`  ${name} | ${c.kick} | ${c.former} | ${c.skip}`);
    for (const a of plan)
        if (a.action === "skip")
            console.log(`  skip ${inGuild.get(a.id)?.tag ?? a.id} (${a.project}): ${a.reason}`);
    console.log(`Open tickets of these members: ${openTickets}`);
    if (apply) {
        const dir = resolve("data/backups");
        mkdirSync(dir, { recursive: true });
        const file = resolve(dir, `former-cleanup-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
        const record = { at: new Date().toISOString(), projects: [...only], plan, kicked: [], kickFailed: [] };
        writeFileSync(file, JSON.stringify(record, null, 2)); // plan on disk before the first kick
        const done = [];
        for (const a of plan) {
            if (a.action === "skip")
                continue;
            if (a.action === "kick") {
                try {
                    await all.get(a.id).kick(`Project ${a.project} dissolved`);
                    record.kicked.push(a.id);
                }
                catch (err) {
                    record.kickFailed.push({ id: a.id, error: err instanceof Error ? err.message : String(err) });
                    continue; // kick failed: keeps access, not marked former
                }
            }
            await prisma.member.update({
                where: { id: a.id },
                data: { status: "former", formerAt: new Date(), formerReason: `Project ${a.project} dissolved`, project: null, module: null, pod: null },
            });
            done.push(a.id);
        }
        const t = await closeTicketsOf(guild, done);
        writeFileSync(file, JSON.stringify({ ...record, former: done, tickets: t }, null, 2));
        console.log(`Done: ${record.kicked.length} kicked, ${done.length} marked former, ${record.kickFailed.length} kick failed, tickets closed ${t.closed} (failed ${t.failed}). Record: ${file}`);
    }
    else {
        console.log("Dry run only. Nothing changed.");
    }
}
finally {
    await client.destroy();
    await prisma.$disconnect();
}
process.exit(0);
//# sourceMappingURL=formerCleanup.js.map