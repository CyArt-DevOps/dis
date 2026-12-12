/**
 * Replay live leave tickets on the TEST server, to see how the automatic leave review performs on real data.
 *
 *   npx tsx --env-file=.env scripts/replay-live-leaves.ts <export dir>      then restart the bot (LEAVE_AUTO=true)
 *
 * <export dir> comes from a read-only export of the live bot (leaves.json, members.json,
 * pending/<liveId>/messages.json + the files interns uploaded).
 *
 * What it does (test guild + local database only; refuses anything else):
 *   • every non-pending live request is copied as history (no channel), so "1 per month" limits count right
 *   • every pending live request gets a thread in the hidden live-leave-replay channel with its card, the intern's
 *     messages and documents, and a pending local row (original dates and request time)
 *   • the bot (LEAVE_AUTO=true) then reviews them like real tickets; rows are marked "replayRow:<id>" so decisions
 *     stay in the thread: no DM, no channel close, no Team Lead note, and the tester may answer for the intern.
 *   • the prior-notice rule is judged from the time the intern actually raised the request, not from today.
 * Re-running skips live ids already copied (BotSetting "replay:<liveId>").
 */
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { REST } from "@discordjs/rest";
import { Routes, ChannelType, PermissionFlagsBits } from "discord-api-types/v10";
import { PrismaClient } from "@prisma/client";

const TEST_GUILD = "1434836356147839048";
const dir: string = process.argv[2] ?? "";
if (!dir) throw new Error("usage: replay-live-leaves.ts <export dir>");
if (process.env.DISCORD_GUILD_ID !== TEST_GUILD) throw new Error("refusing: DISCORD_GUILD_ID is not the test server");
if (!/\/dis_local(\?|$)/.test(process.env.DATABASE_URL ?? "")) throw new Error("refusing: DATABASE_URL is not dis_local");

type Live = { id: number; userId: string; type: string; startAt: string; endAt: string; reason: string; status: string; approvedDays: string | null;
  reviewedById: string | null; reviewedAt: string | null; createdAt: string; halfDay: boolean | number; halfStart: string | null; halfEnd: string | null; channelId: string | null };
type Msg = { author: string; bot: boolean; at: string; content: string; attachments: { name: string; type: string | null; file?: string }[] };

const prisma = new PrismaClient();
const rest = new REST({ version: "10" }).setToken(process.env.DISCORD_TOKEN!);
const leaves: Live[] = JSON.parse(readFileSync(join(dir, "leaves.json"), "utf8"));
const names = new Map<string, string>((JSON.parse(readFileSync(join(dir, "members.json"), "utf8")) as { id: string; fullName: string | null }[])
  .map((m) => [m.id, m.fullName ?? "Intern"]));
const ist = (d: string | Date) => new Date(new Date(d).getTime() + 330 * 60_000).toISOString().replace("T", " ").slice(0, 16) + " IST";
const NO_PINGS = { parse: [] as never[] };

async function mapped(liveId: number): Promise<number | null> {
  const r = await prisma.botSetting.findUnique({ where: { key: `replay:${liveId}` } });
  return r ? Number(r.value) : null;
}
async function remember(liveId: number, localId: number) {
  await prisma.botSetting.upsert({ where: { key: `replay:${liveId}` }, create: { key: `replay:${liveId}`, value: String(localId) }, update: { value: String(localId) } });
}

async function copyRow(l: Live, status: string, channelId: string | null) {
  const row = await prisma.leaveRequest.create({
    data: {
      guildId: TEST_GUILD, userId: l.userId, type: l.type, startAt: new Date(l.startAt), endAt: new Date(l.endAt),
      reason: l.reason, status, approvedDays: status === "pending" ? null : l.approvedDays, reviewedById: status === "pending" ? null : l.reviewedById,
      reviewedAt: status === "pending" || !l.reviewedAt ? null : new Date(l.reviewedAt), createdAt: new Date(l.createdAt),
      channelId, halfDay: Boolean(l.halfDay), halfStart: l.halfStart, halfEnd: l.halfEnd,
    },
  });
  await remember(l.id, row.id);
  return row;
}

// One hidden channel, one thread per ticket: threads do not count toward Discord's 500-channel limit.
let replayChannel: string | null = null;
async function hub(): Promise<string> {
  if (replayChannel) return replayChannel;
  const all = (await rest.get(Routes.guildChannels(TEST_GUILD))) as { id: string; name: string; type: number }[];
  const found = all.find((c) => c.type === ChannelType.GuildText && c.name === "live-leave-replay");
  replayChannel = found?.id ?? ((await rest.post(Routes.guildChannels(TEST_GUILD), {
    body: { name: "live-leave-replay", type: ChannelType.GuildText, topic: "Live leave tickets replayed for the automatic leave review (test only)",
      permission_overwrites: [{ id: TEST_GUILD, type: 0, deny: String(PermissionFlagsBits.ViewChannel) }] },
  })) as { id: string }).id;
  return replayChannel;
}
async function openThread(name: string): Promise<string> {
  const t = (await rest.post(Routes.threads(await hub()), {
    body: { name: name.slice(0, 95), type: ChannelType.PublicThread, auto_archive_duration: 10080 },
  })) as { id: string };
  return t.id;
}

async function send(channelId: string, content: string, files: { name: string; data: Buffer }[] = []) {
  await rest.post(Routes.channelMessages(channelId), { body: { content: content.slice(0, 1990), allowed_mentions: NO_PINGS }, files });
}

async function main() {
  // 1. history (everything already decided on live)
  let history = 0;
  for (const l of leaves.filter((x) => x.status !== "pending")) {
    if (await mapped(l.id)) continue;
    await copyRow(l, l.status, null);
    history++;
  }
  // 2. pending → channel + card + the intern's messages and documents
  const pending = leaves.filter((x) => x.status === "pending");
  let opened = 0;
  for (const l of pending) {
    if (await mapped(l.id)) continue;
    const name = names.get(l.userId) ?? "Intern";
    const ch = { id: await openThread(`#${l.id} ${l.halfDay ? "half day" : l.type} · ${name}`) };
    const row = await copyRow(l, "pending", ch.id);
    // the bot treats this row as a replay: decisions only in the thread, no DM, no close, anyone may answer
    await prisma.botSetting.upsert({ where: { key: `replayRow:${row.id}` }, create: { key: `replayRow:${row.id}`, value: String(l.id) }, update: { value: String(l.id) } });
    const half = l.halfDay ? ` (half day ${l.halfStart}–${l.halfEnd})` : "";
    await send(ch.id, [
      `**Live leave #${l.id} → test #${row.id}** · ${name}`,
      `Type: **${l.type}**${half} · ${ist(l.startAt)} → ${ist(l.endAt)}`,
      `Raised: ${ist(l.createdAt)} · Reason: ${l.reason}`,
      l.channelId && !existsSync(join(dir, "pending", String(l.id), "messages.json")) ? "_The live channel no longer exists; no messages or documents._" : "",
    ].filter(Boolean).join("\n"));
    const mfile = join(dir, "pending", String(l.id), "messages.json");
    if (existsSync(mfile)) {
      const msgs: Msg[] = JSON.parse(readFileSync(mfile, "utf8"));
      for (const m of msgs.filter((x) => !x.bot && (x.content || x.attachments.some((a) => a.file)))) {
        const who = m.author === l.userId ? name : "Staff";
        const files = m.attachments.filter((a) => a.file).map((a) => ({ name: a.name, data: readFileSync(join(dir, "pending", String(l.id), a.file!)) }));
        await send(ch.id, `**${who}** (${ist(m.at)}): ${m.content || "(file)"}`, files);
      }
    }
    opened++;
  }
  console.log(JSON.stringify({ history, opened }));
  console.log("Now restart the bot with LEAVE_AUTO=true: it reviews these pending requests itself (documents in the thread, subjects asked, Agree / Disagree offers).");
}

main().catch((e) => { console.error(e); process.exitCode = 1; }).finally(() => prisma.$disconnect());
