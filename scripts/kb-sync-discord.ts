/**
 * Snapshot the server's information channels into the AI knowledge base.
 * READ-ONLY against Discord (GET requests with the bot token); writes
 * Markdown files under kb/discord/. Run again whenever those channels change.
 *
 *   npx tsx scripts/kb-sync-discord.ts [--out kb/discord]
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { env } from "../src/config/env.js";
import { org } from "../src/config/loader.js";

const API = "https://discord.com/api/v10";
const outDir = process.argv.includes("--out") ? process.argv[process.argv.indexOf("--out") + 1]! : "kb/discord";

async function get<T>(path: string): Promise<T> {
  const res = await fetch(API + path, { headers: { Authorization: `Bot ${env.DISCORD_TOKEN}` } });
  if (!res.ok) throw new Error(`${path}: ${res.status}`);
  return (await res.json()) as T;
}

interface Channel { id: string; name: string; type: number; parent_id: string | null }
interface Message {
  id: string;
  content: string;
  timestamp: string;
  author: { username: string; bot?: boolean };
  embeds?: { title?: string; description?: string; fields?: { name: string; value: string }[] }[];
}

function render(m: Message): string {
  const parts = [m.content];
  for (const e of m.embeds ?? []) {
    if (e.title) parts.push(`### ${e.title}`);
    if (e.description) parts.push(e.description);
    for (const f of e.fields ?? []) parts.push(`**${f.name}**\n${f.value}`);
  }
  return parts.filter(Boolean).join("\n\n").trim();
}

async function main() {
  const channels = await get<Channel[]>(`/guilds/${env.DISCORD_GUILD_ID}/channels`);
  const info = channels.find((c) => c.type === 4 && c.name === org.categories.information.name);
  const wanted = channels.filter((c) => c.type === 0 && c.parent_id === info?.id);
  mkdirSync(outDir, { recursive: true });
  for (const ch of wanted) {
    const msgs: Message[] = [];
    let before = "";
    for (let page = 0; page < 5; page++) {
      const batch = await get<Message[]>(`/channels/${ch.id}/messages?limit=100${before ? `&before=${before}` : ""}`);
      if (!batch.length) break;
      msgs.push(...batch);
      before = batch.at(-1)!.id;
    }
    const body = msgs
      .reverse()
      .map((m) => ({ when: m.timestamp.slice(0, 10), text: render(m) }))
      .filter((m) => m.text.length > 20)
      .map((m) => `## Posted ${m.when}\n\n${m.text}`)
      .join("\n\n");
    writeFileSync(join(outDir, `${ch.name}.md`), `# #${ch.name} (Discord snapshot ${new Date().toISOString().slice(0, 10)})\n\n${body}\n`);
    console.log(`${ch.name}: ${msgs.length} messages`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
