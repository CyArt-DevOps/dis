import { ActionRowBuilder, ModalBuilder, PermissionFlagsBits, SlashCommandBuilder, TextInputBuilder, TextInputStyle, MessageFlags, } from "discord.js";
import { isFounder, isStaff } from "../lib/rbac.js";
import { org } from "../config/loader.js";
import { archiveProject, createProject, dissolveProject, renameProject, restoreFromBackup, } from "../services/projectMgmt.js";
import { assignLead } from "../services/leadership.js";
import { BackupError } from "../services/messageBackup.js";
import { logger } from "../core/logger.js";
import { basename } from "node:path";
/** Discord's upload limit for bot messages in DMs. */
const DM_FILE_LIMIT = 10 * 1024 * 1024;
/** Discord messages are capped at 2000 characters. */
export function clip(text, max = 1990) {
    return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}
const listOf = (items, max = 20) => items.length <= max ? items.join(", ") : `${items.slice(0, max).join(", ")} and ${items.length - max} more`;
/** "Kicked 12 members. Skipped 2: a (staff), b (other project). Failed 1: c." */
export function memberSummary(kicked, skipped, failed) {
    const parts = [`Kicked ${kicked.length} member${kicked.length === 1 ? "" : "s"}.`];
    if (skipped.length)
        parts.push(`Skipped ${skipped.length}: ${listOf(skipped.map((s) => `${s.tag} (${s.reason})`))}.`);
    if (failed.length)
        parts.push(`Could not kick ${failed.length}: ${listOf(failed.map((f) => f.tag))}.`);
    return parts.join(" ");
}
export const PROJECT_WIZARD_ID = "project:wizard";
export function projectWizardModal() {
    const field = (id, label, ph, style = TextInputStyle.Short) => new ActionRowBuilder().addComponents(new TextInputBuilder()
        .setCustomId(id)
        .setLabel(label)
        .setPlaceholder(ph)
        .setStyle(style)
        .setRequired(true));
    return new ModalBuilder()
        .setCustomId(PROJECT_WIZARD_ID)
        .setTitle("New Project")
        .addComponents(field("name", "Display name", "e.g. CyGRC"), field("key", "Short key (no spaces)", "e.g. cygrc"), field("modules", "Number of modules", "e.g. 4"), field("pods", "Pods per module", "e.g. 4"));
}
const projectChoices = () => org.projects.slice(0, 25).map((p) => ({ name: p.name, value: p.key }));
export const project = {
    get data() {
        return new SlashCommandBuilder()
            .setName("project")
            .setDescription("Manage projects")
            .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
            .setDMPermission(false)
            .addSubcommand((sc) => sc
            .setName("create")
            .setDescription("Create a new project")
            .addStringOption((o) => o.setName("key").setDescription("Short key, e.g. ai-siem").setRequired(true))
            .addStringOption((o) => o.setName("name").setDescription("Display name").setRequired(true))
            .addIntegerOption((o) => o.setName("modules").setDescription("Number of modules").setRequired(true).setMinValue(0).setMaxValue(20))
            .addIntegerOption((o) => o.setName("pods").setDescription("Pods per module").setRequired(true).setMinValue(0).setMaxValue(20))
            .addUserOption((o) => o.setName("team_lead").setDescription("Auto-assign this member as Team Lead")))
            .addSubcommand((sc) => sc.setName("wizard").setDescription("Create a project via a guided form"))
            .addSubcommand((sc) => sc
            .setName("rename")
            .setDescription("Rename a project")
            .addStringOption((o) => o.setName("project").setDescription("Project").setRequired(true).addChoices(...projectChoices()))
            .addStringOption((o) => o.setName("new_name").setDescription("New display name").setRequired(true)))
            .addSubcommand((sc) => sc
            .setName("archive")
            .setDescription("Archive a project (lock + move to ARCHIVE)")
            .addStringOption((o) => o.setName("project").setDescription("Project").setRequired(true).addChoices(...projectChoices())))
            .addSubcommand((sc) => sc
            .setName("dissolve")
            .setDescription("Backup, delete channels/roles and KICK all members (DESTRUCTIVE)")
            .addStringOption((o) => o.setName("project").setDescription("Project").setRequired(true).addChoices(...projectChoices()))
            .addStringOption((o) => o.setName("confirm").setDescription("Type the project key. Members of the project will be KICKED.").setRequired(true)))
            .addSubcommand((sc) => sc
            .setName("restore")
            .setDescription("Restore a project from backup file")
            .addStringOption((o) => o.setName("backup_file").setDescription("Absolute path to backup JSON").setRequired(true)));
    },
    async execute(interaction) {
        if (!interaction.inCachedGuild()) {
            await interaction.reply({ content: "Guild only.", flags: MessageFlags.Ephemeral });
            return;
        }
        const actor = await interaction.guild.members.fetch(interaction.user.id);
        if (!isStaff(actor)) {
            await interaction.reply({ content: "Staff only.", flags: MessageFlags.Ephemeral });
            return;
        }
        const sub = interaction.options.getSubcommand();
        if (sub === "wizard") {
            await interaction.showModal(projectWizardModal());
            return;
        }
        if (sub === "create") {
            const key = interaction.options.getString("key", true);
            const name = interaction.options.getString("name", true);
            const modules = interaction.options.getInteger("modules", true);
            const pods = interaction.options.getInteger("pods", true);
            const teamLead = interaction.options.getUser("team_lead");
            await interaction.reply({ content: "Creating project...", flags: MessageFlags.Ephemeral });
            await createProject(interaction.guild, {
                key,
                name,
                modules,
                podsPerModule: pods,
                active: true,
            });
            let extra = "";
            if (teamLead) {
                const member = await interaction.guild.members.fetch(teamLead.id);
                await assignLead({ kind: "Team Lead", member, projectKey: key, actor });
                extra = ` Team Lead <@${teamLead.id}> assigned.`;
            }
            await interaction.editReply(`Project '${name}' created.${extra}`);
            return;
        }
        if (sub === "rename") {
            const key = interaction.options.getString("project", true);
            const newName = interaction.options.getString("new_name", true);
            await interaction.reply({ content: "Renaming...", flags: MessageFlags.Ephemeral });
            await renameProject(interaction.guild, key, newName);
            await interaction.editReply(`Renamed to '${newName}'.`);
            return;
        }
        if (sub === "archive") {
            const key = interaction.options.getString("project", true);
            await interaction.reply({ content: "Archiving...", flags: MessageFlags.Ephemeral });
            await archiveProject(interaction.guild, key);
            await interaction.editReply(`Project '${key}' archived.`);
            return;
        }
        if (sub === "dissolve") {
            if (!isFounder(actor)) {
                await interaction.reply({ content: "Founder only.", flags: MessageFlags.Ephemeral });
                return;
            }
            const key = interaction.options.getString("project", true);
            const confirm = interaction.options.getString("confirm", true);
            if (confirm !== key) {
                await interaction.reply({
                    content: `Confirmation mismatch. Type the project key '${key}' exactly.`,
                    flags: MessageFlags.Ephemeral,
                });
                return;
            }
            await interaction.reply({ content: "Backing up messages before dissolving…", flags: MessageFlags.Ephemeral });
            // Discord drops edits after 15 min, so every edit is best effort and the
            // result also goes out as a DM.
            const edit = (content) => interaction.editReply(content).catch(() => undefined);
            let lastEdit = 0;
            let result;
            try {
                result = await dissolveProject(interaction.guild, key, {
                    actorTag: interaction.user.tag,
                    onProgress: (p) => {
                        if (Date.now() - lastEdit < 2000 && p.index < p.total)
                            return;
                        lastEdit = Date.now();
                        void edit(`Backing up #${p.channel} (${p.index}/${p.total}), ${p.messages.toLocaleString("en-IN")} messages so far…`);
                    },
                    onKickProgress: (done, total) => {
                        if (Date.now() - lastEdit < 2000 && done < total)
                            return;
                        lastEdit = Date.now();
                        void edit(`Removing members (${done}/${total})…`);
                    },
                });
            }
            catch (err) {
                if (!(err instanceof BackupError))
                    throw err;
                const text = `Dissolve of '${key}' stopped, nothing was deleted: ${err.message}`;
                await edit(text);
                await interaction.user.send(text).catch(() => undefined);
                return;
            }
            const name = basename(result.messagesFile);
            const size = (result.messagesBytes / (1024 * 1024)).toFixed(1);
            const lost = result.imageFailures ? ` ${result.imageFailures} image(s) could not be downloaded and are listed by name only.` : "";
            const t = result.tickets;
            const people = memberSummary(result.kicked, result.skipped, result.kickFailed) +
                (t.failed < 0 ? " Could not close their tickets." : t.closed || t.failed ? ` Closed ${t.closed} ticket(s)${t.failed ? `, ${t.failed} failed` : ""}.` : "");
            const emsLine = result.ems === "queued"
                ? " EMS will archive the project for 4 months and block the kicked interns' logins."
                : result.ems === "off"
                    ? " EMS integration is off, so EMS was not updated."
                    : " Could not notify EMS: archive the project and block the interns there by hand (list in the dissolve-members backup file).";
            const dmSent = result.messagesBytes <= DM_FILE_LIMIT
                ? interaction.user.send({ content: clip(`Project '${key}' dissolved. Message backup attached (${size} MB).${lost}\n${people}${emsLine}`), files: [{ attachment: result.messagesFile, name }] })
                : interaction.user.send(clip(`Project '${key}' dissolved. The message backup is ${size} MB, too big for a DM. Download it from the dashboard → Backups (\`${name}\`).${lost}\n${people}${emsLine}`));
            const dmOk = await dmSent.then(() => true, (err) => {
                logger.warn({ err, project: key }, "Could not DM the message backup");
                return false;
            });
            const where = dmOk ? "Sent to your DMs and listed" : "Could not DM you (DMs closed?). It is listed";
            await edit(clip(`Dissolved. Message backup: \`${name}\` (${size} MB). ${where} on the dashboard → Backups.${lost}\n${people}${emsLine}`));
            return;
        }
        if (sub === "restore") {
            if (!isFounder(actor)) {
                await interaction.reply({ content: "Founder only.", flags: MessageFlags.Ephemeral });
                return;
            }
            const file = interaction.options.getString("backup_file", true);
            await interaction.reply({ content: "Restoring...", flags: MessageFlags.Ephemeral });
            await restoreFromBackup(interaction.guild, file);
            await interaction.editReply("Restored.");
            return;
        }
    },
};
//# sourceMappingURL=project.js.map