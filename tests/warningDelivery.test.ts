import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import express from "express";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";

// Warning delivery ladder, the bot's part (EMS decides when): the Acknowledge button on a warning DM, step 2 in a
// private thread (fake channels), the button telling EMS, and the endpoints EMS calls. No Discord, no EMS.

const KEY = "k".repeat(40);
vi.mock("../src/config/env.js", () => ({ env: { DIS_API_KEY: "k".repeat(40), DISCORD_GUILD_ID: "g1" } }));
vi.mock("../src/core/logger.js", () => ({ logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../src/config/loader.js", () => ({ org: { timezone: "Asia/Kolkata", projects: [] } }));

type Row = { id: number; userId: string; status: string; externalUid: string; ackDueAt: Date | null; acknowledgedAt: Date | null };
let rows: Row[] = [];
vi.mock("../src/core/db.js", () => ({
  prisma: { warn: { findUnique: vi.fn(async ({ where }: { where: { externalUid: string } }) => rows.find((r) => r.externalUid === where.externalUid) ?? null) } },
}));
let thread: { via: string; channelId: string | null; messageId: string | null } = { via: "thread", channelId: "t1", messageId: "m1" };
const postInPrivateThread = vi.fn(async () => thread);
vi.mock("../src/services/notify.js", () => ({ postInPrivateThread, dmPaused: () => false, pauseDms: vi.fn() }));
const enqueueEvent = vi.fn(async () => {});
vi.mock("../src/services/emsOutbox.js", () => ({ enqueueEvent }));
vi.mock("../src/services/warnings.js", () => ({
  WARN_ACK_PREFIX: "warn:ack:", removeMemberForEms: vi.fn(), revokeAllWarnings: vi.fn(), WarningError: class extends Error {},
}));
vi.mock("../src/services/autoWarn.js", () => ({ getAutoWarn: vi.fn(), setAutoWarn: vi.fn() }));
const memberSend = vi.fn(async () => ({}));
let online = true;
vi.mock("../src/core/botClient.js", () => ({
  botClient: () => (online ? {} : null),
  botGuild: () => (online ? { members: { fetch: async () => ({ send: memberSend }) } } : null),
}));

const D = await import("../src/services/warningDelivery.js");
const { warningDeliveryRouter } = await import("../src/web/v1/warningDelivery.js");
const { ladderRouter, resetDmThrottleForTests } = await import("../src/web/v1/ladder.js");
const { apiKeyGuard } = await import("../src/web/v1/apiKey.js");

const UID = "0f8fad5b-d9cb-469f-a165-70867728950e";
const MEMBER = "200000000000000001";
let server: Server;
let base: string;
beforeAll(async () => {
  const app = express();
  app.use("/api/v1", apiKeyGuard(() => KEY), ladderRouter, warningDeliveryRouter);
  await new Promise<void>((r) => { server = app.listen(0, r); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));
beforeEach(() => {
  rows = [];
  thread = { via: "thread", channelId: "t1", messageId: "m1" };
  online = true;
  resetDmThrottleForTests();
  for (const f of [postInPrivateThread, enqueueEvent, memberSend]) f.mockClear();
});
const headers = { Authorization: `Bearer ${KEY}`, "Content-Type": "application/json" };
const send = (path: string, body: unknown) => fetch(`${base}${path}`, { method: "POST", headers, body: JSON.stringify(body) });
const json = (c: unknown) => JSON.parse(JSON.stringify(c));

describe("the Acknowledge button id", () => {
  it("carries the EMS uid and the member; parses back; anything else is not a notice button", () => {
    const row = json(D.noticeAckRow(UID, MEMBER));
    const id = row.components[0].custom_id as string;
    expect(id).toBe(`notice-ack:${UID}:${MEMBER}`);
    expect(id.length).toBeLessThanOrEqual(100);
    expect(D.parseNoticeAck(id)).toEqual({ uid: UID, userId: MEMBER });
    expect(D.parseNoticeAck("notice-ack:done")).toBeNull();
    expect(D.parseNoticeAck(`warn:ack:12`)).toBeNull();
  });
});

describe("POST /dm with ackUid (step 1)", () => {
  it("the DM carries the Acknowledge button; without ackUid it is the plain DM as before", async () => {
    expect((await send("/dm", { discordUserId: MEMBER, content: "Notice", ackUid: UID })).status).toBe(200);
    const withBtn = (memberSend.mock.calls[0] as unknown[])[0] as { components: unknown[] };
    expect(json(withBtn.components)[0].components[0].custom_id).toBe(`notice-ack:${UID}:${MEMBER}`);
    resetDmThrottleForTests();
    await send("/dm", { discordUserId: MEMBER, content: "Notice" });
    expect((memberSend.mock.calls[1] as unknown[])[0]).toEqual({ content: "Notice", components: undefined, allowedMentions: { parse: [] } });
  });
  it("400 on an ackUid that is not a uuid", async () => {
    expect((await send("/dm", { discordUserId: MEMBER, content: "Notice", ackUid: "x" })).status).toBe(400);
  });
});

describe("POST /notices/thread (step 2 for a warning DM)", () => {
  it("posts the text in a private thread with the button → 200 { via: thread }", async () => {
    const res = await send("/notices/thread", { discordUserId: MEMBER, content: "We have not seen your acknowledgement.", ackUid: UID, threadName: "Notice" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ via: "thread", channelId: "t1" });
    const [, user, payload] = postInPrivateThread.mock.calls[0] as unknown as [unknown, string, { embeds: unknown[]; components: unknown[]; threadName: string }];
    expect(user).toBe(MEMBER);
    expect(payload.threadName).toBe("Notice");
    expect(json(payload.embeds)[0].description).toMatch(/not seen your acknowledgement/);
    expect(json(payload.components)[0].components[0].custom_id).toBe(`notice-ack:${UID}:${MEMBER}`);
  });
  it("no thread possible → 422 not_deliverable (EMS moves on to the email); offline → 503 (EMS retries)", async () => {
    thread = { via: "none", channelId: null, messageId: null };
    const r1 = await send("/notices/thread", { discordUserId: MEMBER, content: "x" });
    expect(r1.status).toBe(422);
    expect((await r1.json()).error).toBe("not_deliverable");
    online = false;
    expect((await send("/notices/thread", { discordUserId: MEMBER, content: "x" })).status).toBe(503);
  });
  it("400 on a bad body", async () => {
    expect((await send("/notices/thread", { discordUserId: "nope", content: "x" })).status).toBe(400);
  });
});

describe("POST /team-warns/:uid/thread (step 2 for a team-report warning)", () => {
  const open = (over: Partial<Row> = {}) =>
    rows.push({ id: 9, userId: MEMBER, status: "sent", externalUid: UID, ackDueAt: new Date("2026-12-17T06:00:00Z"), acknowledgedAt: null, ...over });
  it("an open warning is posted in a thread with its own Acknowledge button and the deadline", async () => {
    open();
    const res = await send(`/team-warns/${UID}/thread`, { title: "Formal warning", body: "Press Acknowledge by {deadline}." });
    expect(await res.json()).toEqual({ status: "sent", via: "thread" });
    const payload = (postInPrivateThread.mock.calls[0] as unknown as [unknown, string, { embeds: unknown[]; components: unknown[] }])[2];
    expect(json(payload.components)[0].components[0].custom_id).toBe("warn:ack:9");
    expect(json(payload.embeds)[0].description).toMatch(/<t:\d+:f>/);
  });
  it("already acknowledged → says so (EMS records it), nothing posted; closed → its status, nothing posted", async () => {
    open({ status: "acknowledged", acknowledgedAt: new Date("2026-12-16T08:00:00Z") });
    expect(await (await send(`/team-warns/${UID}/thread`, { title: "t", body: "b" })).json()).toEqual({ status: "acknowledged", acknowledgedAt: "2026-12-16T08:00:00.000Z" });
    rows = [];
    open({ status: "revoked" });
    expect(await (await send(`/team-warns/${UID}/thread`, { title: "t", body: "b" })).json()).toEqual({ status: "revoked" });
    expect(postInPrivateThread).not.toHaveBeenCalled();
  });
  it("unknown uid → 404; no thread → 422", async () => {
    expect((await send(`/team-warns/${UID}/thread`, { title: "t", body: "b" })).status).toBe(404);
    open();
    thread = { via: "none", channelId: null, messageId: null };
    expect((await send(`/team-warns/${UID}/thread`, { title: "t", body: "b" })).status).toBe(422);
  });
});

describe("pressing Acknowledge on a ladder warning", () => {
  const press = (customId: string, userId: string) => {
    const i = {
      isButton: () => true, customId, user: { id: userId },
      reply: vi.fn(async () => {}), update: vi.fn(async () => {}), followUp: vi.fn(async () => {}),
    };
    return i;
  };
  it("the member → event notice.acknowledged to EMS, the button turns into a disabled 'Acknowledged'", async () => {
    const i = press(`notice-ack:${UID}:${MEMBER}`, MEMBER);
    expect(D.noticeAckHandler.matches(i as never)).toBe(true);
    await D.noticeAckHandler.handle(i as never);
    expect(enqueueEvent).toHaveBeenCalledWith("notice.acknowledged", expect.objectContaining({ uid: UID, discordUserId: MEMBER }));
    const upd = json((i.update.mock.calls[0] as unknown[])[0]);
    expect(upd.components[0].components[0]).toMatchObject({ label: "Acknowledged", disabled: true });
  });
  it("someone else (staff in the private thread) → refused, EMS not told", async () => {
    const i = press(`notice-ack:${UID}:${MEMBER}`, "300000000000000003");
    await D.noticeAckHandler.handle(i as never);
    expect(enqueueEvent).not.toHaveBeenCalled();
    expect(i.reply).toHaveBeenCalled();
  });
});
