/**
 * Show the automatic ticket answers (TICKET_AUTO) end to end on the TEST server.
 *
 *   npx tsx --env-file=.env scripts/replay-ticket-auto.ts            run the demo conversations
 *   npx tsx --env-file=.env scripts/replay-ticket-auto.ts --clean    delete the demo threads, rows and state
 *
 * One hidden channel "ticket-auto-replay" holds one thread per conversation (threads do not count toward
 * Discord's 500-channel limit). Each thread is a local Ticket row marked "ticketReplay:<id>", opened by the
 * test account, so nobody is pinged and no real intern is named. The intern's side is typed by this script
 * (shown as "Intern (simulated)") and fed to the same functions the messageCreate hook calls.
 * Refuses anything but the test guild and the dis_local database.
 */
import { ChannelType, Client, GatewayIntentBits, PermissionFlagsBits, type TextChannel, type ThreadChannel } from "discord.js";
import { prisma } from "../src/core/db.js";
import { handleTicketReply, readTicketState, startTicketAuto } from "../src/interactions/ticketAuto.js";

const TEST_GUILD = "1434836356147839048";
if (process.env.DISCORD_GUILD_ID !== TEST_GUILD) throw new Error("refusing: DISCORD_GUILD_ID is not the test server");
if (!/\/dis_local(\?|$)/.test(process.env.DATABASE_URL ?? "")) throw new Error("refusing: DATABASE_URL is not dis_local");
process.env.TICKET_AUTO = "true";

const HUB = "ticket-auto-replay";
const TESTER = process.env.REPLAY_OPENER ?? "1434835803451818038"; // the test account (test profile "Ravi Kumar")
const clean = process.argv.includes("--clean");

type Demo = { title: string; type: string; subject: string; details: string; replies: string[]; dropPodRole?: boolean; noRecords?: boolean };
const DEMOS: Demo[] = [
  { title: "Rule 1 · completion, still working", type: "hr-help", subject: "Request for Internship Completion Certificate for College Submission", details: "I need my completion certificate for college.", replies: ["Not yet, my project is still ongoing."], noRecords: true },
  { title: "Rule 1 · completion, handed over", type: "hr-help", subject: "Internship Completion Certificate, LOR", details: "Please share my completion letter and LOR.", replies: ["Yes, I handed over my project to my Team Lead last week."], noRecords: true },
  { title: "Rule 1 · completion, Tenure Completed form says handed over", type: "hr-help", subject: "Regarding Internship Completion", details: "When will I get my completion letter?", replies: [] },
  { title: "Rule 2 · deposit refund", type: "general", subject: "Not received my security deposit", details: "My internship is over but the deposit has not come back.", replies: [] },
  { title: "Rule 3 · alt account, pod missing → updated", type: "technical", subject: "Unable to access ems portal", details: "/link says this is a second account.", replies: ["Name: Ravi Kumar\nProject: Op Sour", "Module 2, Pod 1\nEmail: ravi.intern@cyart.io"], dropPodRole: true },
  { title: "Rule 3 · alt account, already correct", type: "project", subject: "/link", details: "EMS says alt account.", replies: ["1. Ravi Kumar\n2. Op Sour\n3. M2 P1\n4. ravi.intern@cyart.io"] },
  { title: "Rule 3 · alt account, project differs", type: "technical", subject: "Ems glitch", details: "I can't log in to EMS.", replies: ["Name: Ravi Kumar\nProject: DarkTrace\nModule 1 Pod 2\nEmail: ravi.intern@cyart.io"] },
  { title: "No details → asked first, then answered", type: "general", subject: "Internship", details: ".", replies: ["When will I get my internship completion certificate? My project is still going on."], noRecords: true },
  { title: "Rule 4 · handover meeting", type: "meeting", subject: "Project handover meeting", details: "My project is finished, I want to schedule the handover meeting.", replies: ["Any time is fine", "Thursday afternoon, 3 pm"] },
];

const client = new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers] });
await client.login(process.env.DISCORD_TOKEN);
await new Promise<void>((r) => (client.isReady() ? r() : client.once("clientReady", () => r())));
const guild = await client.guilds.fetch(TEST_GUILD);
await guild.roles.fetch();
await guild.members.fetch();
const channels = await guild.channels.fetch();
let hub = channels.find((c) => c?.type === ChannelType.GuildText && c.name === HUB) as TextChannel | undefined;

if (clean) {
  const rows = await prisma.botSetting.findMany({ where: { key: { startsWith: "ticketReplay:" } } });
  const ids = rows.map((r) => Number(r.key.split(":")[1]));
  await prisma.botSetting.deleteMany({ where: { key: { in: [...rows.map((r) => r.key), ...ids.map((i) => `ticketAuto:${i}`)] } } });
  await prisma.ticket.deleteMany({ where: { id: { in: ids } } });
  if (hub) await hub.delete("ticket-auto replay cleanup");
  console.log(`cleaned ${ids.length} replay tickets${hub ? " and the replay channel" : ""}`);
  await client.destroy();
  await prisma.$disconnect();
  process.exit(0);
}

hub ??= await guild.channels.create({
  name: HUB, type: ChannelType.GuildText, topic: "Automatic ticket answers, demo conversations (test only)",
  permissionOverwrites: [{ id: guild.roles.everyone.id, deny: [PermissionFlagsBits.ViewChannel] }],
});

const NO_PINGS = { parse: [] as never[] };
for (const d of DEMOS) {
  if (d.dropPodRole) {
    // The test account loses its pod role first, so the check has something to fix (assignRoles puts it back).
    const gm = await guild.members.fetch(TESTER);
    const pod = gm.roles.cache.find((r) => /^Op Sour .* Pod \d+$/.test(r.name));
    if (pod) await gm.roles.remove(pod, "ticket-auto demo: simulate a second account without its pod");
    await prisma.member.update({ where: { id: TESTER }, data: { pod: null } }).catch(() => {});
    console.log(`removed pod role: ${pod?.name ?? "(none found)"}`);
  }
  const thread: ThreadChannel = await hub.threads.create({ name: d.title.slice(0, 95), autoArchiveDuration: 10080 });
  // noRecords: opened as the bot's own id, which has no Tenure Completed form or profile
  const opener = d.noRecords ? client.user!.id : TESTER;
  const row = await prisma.ticket.create({ data: { guildId: TEST_GUILD, channelId: thread.id, type: d.type, subject: d.subject, openerId: opener, status: "open" } });
  await prisma.botSetting.create({ data: { key: `ticketReplay:${row.id}`, value: d.title } });
  await thread.send({ content: `**Ticket #${row.id} · ${d.type}**\n**Subject:** ${d.subject}\n**Details:** ${d.details}`, allowedMentions: NO_PINGS });
  await startTicketAuto(guild, row.id, { subject: d.subject, details: d.details });
  for (const reply of d.replies) {
    await thread.send({ content: `🧑‍🎓 **Intern (simulated):** ${reply}`, allowedMentions: NO_PINGS });
    await handleTicketReply(guild, row.id, reply);
  }
  const s = await readTicketState(row.id);
  console.log(`#${row.id}\t${d.title}\t→ ${s?.kind} / ${s?.step}${s?.note ? ` (${s.note})` : ""}\tthread ${thread.id}`);
}
await client.destroy();
await prisma.$disconnect();
process.exit(0);
