/**
 * Members left behind by projects dissolved before dissolve kicked people (2026-11-17).
 * Pure: the caller passes Member rows, the current project list and who is still in the server.
 */
import { projectKeyOf } from "../services/integrationPayloads.js";
/**
 * @param rows active Member rows with a project
 * @param projects projects that still exist
 * @param currentRoles role names of every existing project (a holder is never removed)
 * @param inGuild guild members by id (absent = no longer in the server)
 * @param only old project names to act on (as written in Member.project); empty = all, for the dry run
 */
export function planLeftovers(rows, projects, currentRoles, inGuild, only = new Set()) {
    const out = [];
    for (const r of rows) {
        if (!r.project || projectKeyOf(r.project, projects))
            continue; // project still exists
        const project = r.project.trim();
        if (only.size && !only.has(project))
            continue;
        const gm = inGuild.get(r.id);
        if (!gm)
            out.push({ id: r.id, project, action: "former" });
        else if (gm.bot)
            out.push({ id: r.id, project, action: "skip", reason: "bot" });
        else if (gm.staff)
            out.push({ id: r.id, project, action: "skip", reason: "staff" });
        else if (gm.roleNames.some((n) => currentRoles.has(n)))
            out.push({ id: r.id, project, action: "skip", reason: "current project" });
        else
            out.push({ id: r.id, project, action: "kick" });
    }
    return out;
}
//# sourceMappingURL=formerCleanup.js.map