import { ChannelType, MessageFlags } from "discord.js";
import { TICKET_IDS, canReopenTicket, claimTicket, closeTicket, createTicket, detailsModal, findTicketType, reopenTicket, typeSelect, } from "../services/tickets.js";
import { isStaff } from "../lib/rbac.js";
import { prisma } from "../core/db.js";
import { grantVoiceAccess, ticketTypeToOffice } from "../services/meeting.js";
import { findProject } from "../config/loader.js";
import { roleNames } from "../lib/names.js";
import { startTicketAuto } from "./ticketAuto.js";
function cid(i) {
    if (i.isButton() ||
        i.isStringSelectMenu() ||
        i.isModalSubmit())
        return i.customId;
    return undefined;
}
/**
 * A short, public-safe reason. Prisma errors are long and expose query details,
 * and nearly always mean the database was busy or unreachable for a moment.
 */
export function errorText(err) {
    if (!(err instanceof Error))
        return "unknown error. Please try again.";
    if (err.name.startsWith("PrismaClient") || /prisma/i.test(err.message))
        return "the database is busy right now. Please try again in a minute.";
    return err.message;
}
/**
 * The ticket a button belongs to. Looked up by channel first: the id baked into
 * the custom id goes stale if tickets are ever renumbered, the channel does not.
 */
async function ticketIdFor(i) {
    if (i.channelId) {
        const row = await prisma.ticket.findFirst({ where: { channelId: i.channelId }, select: { id: true } });
        if (row)
            return row.id;
    }
    return Number(cid(i).split(":")[2]);
}
export const openHandler = {
    id: "ticket:open",
    matches: (i) => i.isButton() && cid(i) === TICKET_IDS.open,
    async handle(i) {
        if (!i.isButton())
            return;
        await i.reply({
            content: "Pick a category:",
            components: [typeSelect()],
            flags: MessageFlags.Ephemeral,
        });
    },
};
export const openProjectHandler = {
    id: "ticket:openproject",
    matches: (i) => i.isButton() && (cid(i)?.startsWith(TICKET_IDS.openproject + ":") ?? false),
    async handle(i) {
        if (!i.isButton())
            return;
        const projectKey = cid(i).split(":")[2] ?? "";
        // Carry the project key through to the modal so the ticket routes to that
        // project's Team Lead.
        await i.showModal(detailsModal("project", projectKey));
    },
};
export const talkManagerHandler = {
    id: "ticket:talk:manager",
    matches: (i) => i.isButton() && cid(i) === TICKET_IDS.talkManager,
    async handle(i) {
        if (!i.isButton())
            return;
        await i.showModal(detailsModal("meeting"));
    },
};
export const talkHrHandler = {
    id: "ticket:talk:hr",
    matches: (i) => i.isButton() && cid(i) === TICKET_IDS.talkHr,
    async handle(i) {
        if (!i.isButton())
            return;
        await i.showModal(detailsModal("hr-help"));
    },
};
export const typeHandler = {
    id: "ticket:type",
    matches: (i) => i.isStringSelectMenu() && cid(i) === TICKET_IDS.type,
    async handle(i) {
        if (!i.isStringSelectMenu())
            return;
        const key = i.values[0];
        const type = key ? findTicketType(key) : undefined;
        if (!type) {
            await i.reply({ content: "Unknown category.", flags: MessageFlags.Ephemeral });
            return;
        }
        await i.showModal(detailsModal(type.key));
    },
};
export const modalHandler = {
    id: "ticket:modal",
    // createTicket creates a channel + DB rows — defer the ephemeral reply first.
    ack: "reply",
    matches: (i) => i.isModalSubmit() && (cid(i)?.startsWith(TICKET_IDS.modal + ":") ?? false),
    async handle(i) {
        if (!i.isModalSubmit() || !i.inCachedGuild())
            return;
        const parts = cid(i).split(":");
        const key = parts[2] ?? "";
        const projectKey = parts[3]; // present for project-support tickets
        const type = findTicketType(key);
        if (!type) {
            await i.editReply({ content: "Unknown category." });
            return;
        }
        const subject = i.fields.getTextInputValue("subject");
        const details = i.fields.getTextInputValue("details");
        const opener = await i.guild.members.fetch(i.user.id);
        // For project tickets, route to THAT project's Team Lead (+ Manager/Founder).
        let staffOverride;
        if (key === "project" && projectKey) {
            const p = findProject(projectKey);
            if (p)
                staffOverride = [roleNames.projectTeamLead(p), "Manager", "Founder"];
        }
        try {
            const { channelId, ticketId } = await createTicket(i.guild, opener, type, subject, details, staffOverride);
            await i.editReply(`Ticket created: <#${channelId}>`);
            // TICKET_AUTO: the bot answers completion / refund / account / handover tickets (never throws).
            void startTicketAuto(i.guild, ticketId, { subject, details });
        }
        catch (err) {
            await i.editReply(`Failed: ${errorText(err)}`);
        }
    },
};
export const claimHandler = {
    id: "ticket:claim",
    matches: (i) => i.isButton() && (cid(i)?.startsWith(TICKET_IDS.claim + ":") ?? false),
    async handle(i) {
        if (!i.isButton() || !i.inCachedGuild())
            return;
        // i.member comes with the interaction — no API round trip. Anything slow
        // (DB lookup, permission edits) runs only after the defer, so the 3s
        // window can't be missed.
        const staff = i.member;
        if (!isStaff(staff)) {
            await i.reply({ content: "Staff only.", flags: MessageFlags.Ephemeral });
            return;
        }
        await i.deferReply();
        try {
            const id = await ticketIdFor(i);
            await claimTicket(i.guild, id, staff);
            await i.editReply({ content: `Claimed by <@${staff.id}>.` });
        }
        catch (err) {
            await i.editReply({
                content: `Failed: ${errorText(err)}`,
            });
        }
    },
};
export const closeHandler = {
    id: "ticket:close",
    matches: (i) => i.isButton() && (cid(i)?.startsWith(TICKET_IDS.close + ":") ?? false),
    async handle(i) {
        if (!i.isButton() || !i.inCachedGuild())
            return;
        const member = i.member;
        await i.reply({ content: "Closing ticket..." });
        try {
            const id = await ticketIdFor(i);
            await closeTicket(i.guild, id, member);
        }
        catch (err) {
            // Replace the public "Closing ticket..." line: an error only the clicker
            // could see left the channel looking like the bot ignored the button.
            await i
                .editReply({ content: `Could not close the ticket: ${errorText(err)}` })
                .catch(() => { });
        }
    },
};
export const reopenHandler = {
    id: "ticket:reopen",
    matches: (i) => i.isButton() && (cid(i)?.startsWith(TICKET_IDS.reopen + ":") ?? false),
    async handle(i) {
        if (!i.isButton() || !i.inCachedGuild())
            return;
        const member = i.member;
        const channel = i.channel;
        if (!channel || channel.type !== ChannelType.GuildText) {
            await i.reply({ content: "Invalid channel.", flags: MessageFlags.Ephemeral });
            return;
        }
        if (!canReopenTicket(channel, member)) {
            await i.reply({ content: "Only this ticket's staff can reopen it.", flags: MessageFlags.Ephemeral });
            return;
        }
        await i.reply({ content: "Reopening ticket..." });
        try {
            const id = await ticketIdFor(i);
            await reopenTicket(i.guild, id, member);
        }
        catch (err) {
            await i
                .editReply({ content: `Could not reopen the ticket: ${errorText(err)}` })
                .catch(() => { });
        }
    },
};
export const vcGrantHandler = {
    id: "ticket:vcgrant",
    matches: (i) => i.isButton() && (cid(i)?.startsWith(TICKET_IDS.vcgrant + ":") ?? false),
    async handle(i) {
        if (!i.isButton() || !i.inCachedGuild())
            return;
        const staff = i.member;
        if (!isStaff(staff)) {
            await i.reply({ content: "Staff only.", flags: MessageFlags.Ephemeral });
            return;
        }
        // DB lookups and grantVoiceAccess are slow — defer before any of them.
        await i.deferReply();
        try {
            const id = await ticketIdFor(i);
            const ticket = await prisma.ticket.findUnique({ where: { id } });
            if (!ticket) {
                await i.editReply({ content: "Ticket not found." });
                return;
            }
            const office = ticketTypeToOffice(ticket.type);
            if (!office) {
                await i.editReply({ content: "This ticket type has no office VC." });
                return;
            }
            const res = await grantVoiceAccess(i.guild, ticket.openerId, office, 30, staff.id);
            await i.editReply({
                content: `Granted <@${ticket.openerId}> access to **${res.channelName}** until <t:${Math.floor(res.expiresAt.getTime() / 1000)}:t>.`,
            });
        }
        catch (err) {
            await i.editReply({
                content: `Failed: ${errorText(err)}`,
            });
        }
    },
};
export const ticketHandlers = [
    openHandler,
    openProjectHandler,
    talkManagerHandler,
    talkHrHandler,
    typeHandler,
    modalHandler,
    claimHandler,
    closeHandler,
    reopenHandler,
    vcGrantHandler,
];
//# sourceMappingURL=tickets.js.map