import { resolve } from "node:path";
import { Events } from "discord.js";
import { gatewayReady } from "./lib/gatewayHealth.js";
import { DowntimeDetector } from "./services/downtime/detector.js";
import { setBotClient } from "./core/botClient.js";
import { startWarningSweep, stopWarningSweep, warningAckHandler } from "./services/warnings.js";
import { noticeAckHandler } from "./services/warningDelivery.js";
import { ensureHoursPanels, hoursButtonHandler, hoursCommand } from "./services/voiceSummary.js";
import { syncGuildCommands } from "./services/commandSync.js";
import { startHoursDigest, stopHoursDigest } from "./services/hoursDigest.js";
import { env } from "./config/env.js";
import { createClient } from "./core/client.js";
import { logger } from "./core/logger.js";
import { registry } from "./core/registry.js";
import { registerAllCommands } from "./commands/index.js";
import { registerReady } from "./events/ready.js";
import { registerInteractionCreate } from "./events/interactionCreate.js";
import { registerGuildMemberAdd } from "./events/guildMemberAdd.js";
import { registerLogging } from "./events/logging.js";
import { registerVoiceTracking } from "./events/voiceTracking.js";
import { closeAllOpenSessions, closeStaleSessionsOnBoot, reopenActiveSessions, startAttendanceSweep, stopAttendanceSweep, } from "./services/attendance.js";
import { initMeetings, restoreGrants } from "./services/meeting.js";
import { setMeetingHooks, startScheduler, stopScheduler } from "./services/meetingScheduler.js";
import { handleMeetingEnd, finalizeMeetingAttendance, handleMeetingStart, handleMeetingTick, initMeetingAttendance, } from "./services/meetingAttendance.js";
import { leaveHandlers } from "./interactions/leave.js";
import { tenureHandlers } from "./interactions/tenure.js";
import { ensureTenureAnnouncement } from "./services/tenure.js";
import { startMonthlySummary, stopMonthlySummary } from "./services/monthlySummary.js";
import { startOutbox, stopOutbox } from "./services/emsOutbox.js";
import { warmMemberCache, rewarmMemberCache } from "./services/memberCache.js";
import { verificationHandlers } from "./interactions/verification.js";
import { emsLinkHandlers } from "./interactions/emsLink.js";
import { rosterLinkHandlers } from "./interactions/rosterLink.js";
import { passwordResetHandlers } from "./interactions/passwordReset.js";
import { ticketHandlers } from "./interactions/tickets.js";
import { startTicketArchiveSweep, stopTicketArchiveSweep } from "./services/tickets.js";
import { startScheduledMessages, stopScheduledMessages, } from "./services/scheduledMessages.js";
import { projectWizardHandler } from "./interactions/project.js";
import { meetingPeopleSelectHandler } from "./interactions/meetingPeople.js";
import { scheduleModalHandler } from "./interactions/schedule.js";
import { connectDb, disconnectDb } from "./core/db.js";
import { runShutdown } from "./core/shutdown.js";
import { startDashboard, stopDashboard } from "./web/server.js";
import { leaveOfferHandler, onLeaveChannelMessage, reviewPendingLeaves } from "./interactions/leaveAuto.js";
import { onTicketChannelMessage, ticketDraftHandler } from "./interactions/ticketAuto.js";
import { startLeaveCloseSweep } from "./services/leaveChannelClose.js";
/**
 * Apply pending migrations before the first query.
 *
 * The hosting panel runs `node dist/index.js` directly — never `npm start` — so
 * there is no other hook where migrations can run on the server. Doing it here
 * also means .env is already loaded, which `prisma migrate deploy` needs and
 * npm's postinstall cannot rely on.
 *
 * A failure is logged but not fatal: an unreachable migration step should not
 * keep an otherwise-healthy bot offline, and the schema is usually already current.
 */
async function applyMigrations() {
    const { execFile } = await import("node:child_process");
    const { promisify } = await import("node:util");
    const { createRequire } = await import("node:module");
    try {
        // Run the Prisma CLI through this node binary instead of npx: Node refuses to
        // spawn .cmd shims on Windows without a shell (spawn EINVAL), and skipping npx
        // also avoids its slow package resolution on every boot.
        const prismaCli = createRequire(import.meta.url).resolve("prisma/build/index.js");
        const { stdout } = await promisify(execFile)(process.execPath, [prismaCli, "migrate", "deploy"], { cwd: process.cwd(), timeout: 120_000 });
        logger.info({ out: stdout.trim().split(/\r?\n/).slice(-2).join(" ") }, "Migrations applied");
    }
    catch (err) {
        logger.error({ err }, "Migration step failed — continuing with the existing schema");
    }
}
async function main() {
    // Downtime credit (spec 2026-12-16): measure the gap since the last heartbeat
    // before anything slow runs, so boot time counts as downtime too.
    const downtime = new DowntimeDetector(env.DISCORD_GUILD_ID, resolve("data/heartbeat.json"));
    downtime.onBoot(new Date());
    let downtimeTimer = null;
    await applyMigrations();
    await connectDb();
    registerAllCommands();
    for (const h of verificationHandlers)
        registry.registerHandler(h);
    for (const h of emsLinkHandlers)
        registry.registerHandler(h);
    for (const h of rosterLinkHandlers)
        registry.registerHandler(h);
    for (const h of passwordResetHandlers)
        registry.registerHandler(h);
    for (const h of ticketHandlers)
        registry.registerHandler(h);
    for (const h of leaveHandlers)
        registry.registerHandler(h);
    registry.registerHandler(leaveOfferHandler);
    registry.registerHandler(ticketDraftHandler);
    for (const h of tenureHandlers)
        registry.registerHandler(h);
    registry.registerHandler(projectWizardHandler);
    registry.registerHandler(meetingPeopleSelectHandler);
    registry.registerHandler(scheduleModalHandler);
    registry.registerHandler(warningAckHandler);
    registry.registerHandler(noticeAckHandler);
    registry.registerHandler(hoursButtonHandler);
    registry.registerCommand(hoursCommand);
    await closeStaleSessionsOnBoot();
    const client = createClient();
    initMeetings(client);
    registerReady(client);
    registerInteractionCreate(client);
    registerGuildMemberAdd(client);
    registerLogging(client);
    registerVoiceTracking(client);
    initMeetingAttendance(client);
    setMeetingHooks({
        onStart: handleMeetingStart,
        onTick: handleMeetingTick,
        onFinalize: finalizeMeetingAttendance,
        onEnd: handleMeetingEnd,
    });
    client.once(Events.ClientReady, () => {
        setBotClient(client);
        // Start the sweep even if the reopen fails: with .then() alone one DB error
        // here meant no attendance checkpoint for the whole life of the process.
        // The sweep reconciles every minute, so it opens anyone missed here.
        void reopenActiveSessions(client)
            .catch((err) => logger.error({ err }, "Reopening voice sessions on boot failed; the sweep will retry"))
            .finally(() => startAttendanceSweep(client));
        startWarningSweep(client);
        startHoursDigest(client);
        // Private "Check my hours" panel in each project's #general, and push the
        // slash command list so new commands (like /hours) appear without a manual register.
        for (const g of client.guilds.cache.values()) {
            void ensureHoursPanels(g).catch((err) => logger.warn({ err }, "Hours panel check failed"));
        }
        void syncGuildCommands().catch((err) => logger.warn({ err }, "Slash command sync failed"));
        void restoreGrants();
        startScheduler(client);
        // Rejected leave channels close after their wait (6 h), also across restarts.
        startLeaveCloseSweep(client);
        // Automatic leave review (LEAVE_AUTO=true): answer pending requests left unanswered, then read uploads.
        for (const g of client.guilds.cache.values()) {
            void reviewPendingLeaves(g)
                .then((n) => n && logger.info({ reviewed: n }, "Pending leave requests reviewed automatically"))
                .catch((err) => logger.warn({ err }, "Automatic review of pending leave failed"));
        }
        client.on(Events.MessageCreate, (m) => void onLeaveChannelMessage(m).catch((err) => logger.warn({ err }, "Leave upload handling failed")));
        client.on(Events.MessageCreate, (m) => void onTicketChannelMessage(m).catch((err) => logger.warn({ err }, "Ticket reply handling failed")));
        startMonthlySummary(client);
        startOutbox();
        // /v1/members reads leadership from guild.members.cache, which is only
        // complete after a full fetch (retried with backoff until it succeeds).
        // Non-blocking so a slow gateway can't delay startup.
        const guild = client.guilds.cache.get(env.DISCORD_GUILD_ID);
        if (guild)
            void warmMemberCache(guild);
        // Later reconnects (new gateway session, guild back from an outage) can leave the member cache short: re-fetch.
        client.on(Events.ShardReady, () => {
            const g = client.guilds.cache.get(env.DISCORD_GUILD_ID);
            if (g)
                rewarmMemberCache(g, "shardReady");
        });
        client.on(Events.GuildAvailable, (g) => {
            if (g.id === env.DISCORD_GUILD_ID)
                rewarmMemberCache(g, "guildAvailable");
        });
        startTicketArchiveSweep(client);
        startScheduledMessages(client);
        // Downtime: gateway drops of 3+ min become credit windows (saved once the DB answers).
        client.on(Events.ShardDisconnect, () => downtime.markDown(new Date()));
        client.on(Events.ShardReconnecting, () => downtime.markDown(new Date()));
        client.on(Events.ShardResume, () => downtime.markUp(new Date()));
        client.on(Events.ShardReady, () => downtime.markUp(new Date()));
        downtime.onReady(new Date());
        void downtime.flush();
        downtimeTimer = setInterval(() => {
            void downtime.tick(new Date(), gatewayReady(client.ws.shards.values(), Date.now())).catch((err) => logger.warn({ err }, "Downtime tick failed"));
        }, 60_000);
        downtimeTimer.unref();
        void startDashboard();
        // EMS access announcement with the Tenure Completed button (posted once, edited when its text changes).
        void ensureTenureAnnouncement(client).catch((err) => logger.warn({ err }, "Tenure announcement failed"));
    });
    let shuttingDown = false;
    const shutdown = async (signal) => {
        if (shuttingDown)
            return;
        shuttingDown = true;
        logger.info({ signal }, "Shutting down");
        // Every step is bounded and a watchdog forces exit, well inside systemd's
        // 120 s TimeoutStopSec. Credit + close active voice sessions before the DB
        // closes so a deploy doesn't leave dangling sessions; anything left is
        // recovered from the last checkpoint at boot (closeStaleSessionsOnBoot).
        await runShutdown({
            stopTimers: () => {
                stopScheduler();
                stopMonthlySummary();
                stopOutbox();
                stopTicketArchiveSweep();
                stopWarningSweep();
                stopHoursDigest();
                stopScheduledMessages();
                stopAttendanceSweep();
                stopDashboard();
                if (downtimeTimer)
                    clearInterval(downtimeTimer);
                downtime.onShutdown(new Date());
            },
            closeSessions: closeAllOpenSessions,
            disconnect: disconnectDb,
            destroyClient: () => client.destroy(),
            exit: (code) => process.exit(code),
            sessionsTimeoutMs: 15_000,
            disconnectTimeoutMs: 5_000,
            hardDeadlineMs: 30_000,
        });
    };
    process.on("SIGINT", () => void shutdown("SIGINT"));
    process.on("SIGTERM", () => void shutdown("SIGTERM"));
    process.on("unhandledRejection", (reason) => {
        logger.error({ reason }, "Unhandled rejection");
    });
    await loginWithRetry(client);
}
/**
 * Retry the INITIAL gateway login on transient network errors (connect timeout,
 * DNS/reset) with capped exponential backoff. discord.js handles reconnects on
 * its own once logged in — it's only this first login that used to crash the
 * whole process on a single blip, taking every interaction down with it until a
 * human restarted the bot. An auth error (bad token) is not transient: fail fast.
 */
async function loginWithRetry(client) {
    const MAX_DELAY_MS = 60_000;
    let attempt = 0;
    for (;;) {
        try {
            await client.login(env.DISCORD_TOKEN);
            return;
        }
        catch (err) {
            const code = err?.code;
            if (code === "TokenInvalid" || code === 401)
                throw err; // not transient
            attempt += 1;
            const delay = Math.min(1000 * 2 ** (attempt - 1), MAX_DELAY_MS);
            logger.warn({ err, attempt, delayMs: delay }, "Gateway login failed — retrying");
            await new Promise((r) => setTimeout(r, delay));
        }
    }
}
main().catch((err) => {
    logger.error({ err }, "Fatal startup error");
    process.exit(1);
});
//# sourceMappingURL=index.js.map