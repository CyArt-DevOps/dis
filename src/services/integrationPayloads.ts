import type { ProjectDef } from "../config/loader.js";
import { moduleLabel, roleNames } from "../lib/names.js";

/** Wire shapes for the EMS integration. EMS's disMapping.js consumes these. */
/** A pod a member represents (project = lower-case key). */
export interface PodRef {
  project: string;
  module: number;
  pod: number;
}

export interface Leadership {
  teamLeadOf: string[];
  coLeadOf: string[];
  podRepOf: PodRef[];
}

export interface MemberDto {
  id: string;
  fullName: string;
  tag: string | null;
  batch: string | null;
  project: string | null;
  module: number | null;
  pod: number | null;
  status: string;
  verificationStatus: string;
  updatedAt: string;
  /** null = unknown (the member is not in the bot's member cache): EMS keeps what it had, never demotes. */
  leadership: Leadership | null;
}

/**
 * Sub-project C: outbox event "rep.changed" — a /rep assign | remove in Discord. EMS refreshes the members' leadership and
 * writes rep_role_events (source "discord"). Changes EMS asked for (POST / DELETE /api/v1/reps) are not echoed back.
 */
export interface RepChangedEvent {
  action: "assigned" | "removed" | "replaced";
  discordUserId: string;
  project: string; // lower-case key
  module: number;
  pod: number;
  replacedDiscordUserId: string | null;
  source: "discord";
  actorDiscordId: string;
  reason: string | null;
  leadership: Leadership;
  replacedLeadership: Leadership | null;
}

export function repChangedPayload(e: Omit<RepChangedEvent, "source" | "project" | "replacedDiscordUserId" | "reason" | "replacedLeadership"> & {
  project: string;
  replacedDiscordUserId?: string | null;
  reason?: string | null;
  replacedLeadership?: Leadership | null;
}): RepChangedEvent {
  return {
    action: e.action,
    discordUserId: e.discordUserId,
    project: e.project.toLowerCase(),
    module: e.module,
    pod: e.pod,
    replacedDiscordUserId: e.replacedDiscordUserId ?? null,
    source: "discord",
    actorDiscordId: e.actorDiscordId,
    reason: e.reason ?? null,
    leadership: e.leadership,
    replacedLeadership: e.replacedLeadership ?? null,
  };
}

export interface OrgDto {
  projects: { key: string; name: string; active: boolean; modules: { num: number; name: string; pods: number[] }[] }[];
}

type ProjectLike = Pick<ProjectDef, "key" | "name" | "modules" | "podsPerModule" | "active" | "moduleNames">;

/**
 * Leads live only as Discord roles ("<Project> Team Lead", "<Project> M<m> P<n> Representative"),
 * so derive them from role names. All are matched without case (like rbac and findRoleCi); rep roles only for pods that exist.
 */
export function leadershipFromRoleNames(names: string[], projects: ProjectLike[]): Leadership {
  const lower = new Set(names.map((n) => n.toLowerCase()));
  const out: Leadership = { teamLeadOf: [], coLeadOf: [], podRepOf: [] };
  for (const p of projects) {
    if (lower.has(roleNames.projectTeamLead(p as ProjectDef).toLowerCase())) out.teamLeadOf.push(p.key);
    if (lower.has(roleNames.projectCoLead(p as ProjectDef).toLowerCase())) out.coLeadOf.push(p.key);
    for (let m = 1; m <= p.modules; m++)
      for (let pd = 1; pd <= p.podsPerModule; pd++)
        if (lower.has(roleNames.podRep(p as ProjectDef, m, pd).toLowerCase()))
          out.podRepOf.push({ project: p.key.toLowerCase(), module: m, pod: pd });
  }
  out.podRepOf.sort((a, b) => a.project.localeCompare(b.project) || a.module - b.module || a.pod - b.pod);
  return out;
}

/**
 * Leadership right after a role change. discord.js does not update `member.roles.cache` synchronously after
 * roles.add / roles.remove, so start from the cached names, add the names just added and drop the ones just
 * removed (without case).
 */
export function leadershipAfterChange(cached: string[], added: string[], removed: string[], projects: ProjectLike[]): Leadership {
  const gone = new Set(removed.map((n) => n.toLowerCase()));
  const names = [...cached, ...added].filter((n) => !gone.has(n.toLowerCase()));
  return leadershipFromRoleNames(names, projects);
}

/**
 * Member.project stores the project's display name (onboarding writes p.name),
 * but EMS keys projects by `key`. Accept either, return the key (null if the
 * project no longer exists in org.json). Case and surrounding whitespace are ignored.
 */
export function projectKeyOf(value: string | null, projects: Pick<ProjectDef, "key" | "name">[]): string | null {
  if (!value) return null;
  const exact = projects.find((p) => p.key === value || p.name === value);
  if (exact) return exact.key;
  // Hand-edited rows and older onboarding wrote names with stray case/whitespace.
  const v = normProject(value);
  if (!v) return null;
  return projects.find((p) => normProject(p.key) === v || normProject(p.name) === v)?.key ?? null;
}

/** Trimmed, lower-case form used to compare project keys and names. */
export function normProject(value: string): string {
  return value.trim().toLowerCase();
}

export function memberDto(
  m: {
    id: string;
    fullName: string | null;
    displayName: string | null;
    tag: string | null;
    batch: string | null;
    project: string | null;
    module: number | null;
    pod: number | null;
    status: string;
    verificationStatus: string;
    updatedAt: Date;
  },
  leadership: Leadership | null
): MemberDto {
  return {
    id: m.id,
    fullName: m.fullName ?? m.displayName ?? m.tag ?? m.id,
    tag: m.tag,
    batch: m.batch,
    project: m.project,
    module: m.module,
    pod: m.pod,
    status: m.status,
    verificationStatus: m.verificationStatus,
    updatedAt: m.updatedAt.toISOString(),
    leadership,
  };
}

export function orgDto(projects: ProjectLike[]): OrgDto {
  return {
    projects: projects.map((p) => ({
      key: p.key,
      name: p.name,
      active: p.active,
      modules: Array.from({ length: p.modules }, (_, i) => ({
        num: i + 1,
        name: moduleLabel(p as ProjectDef, i + 1),
        pods: Array.from({ length: p.podsPerModule }, (_, j) => j + 1),
      })),
    })),
  };
}
