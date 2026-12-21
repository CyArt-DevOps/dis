import { z } from "zod";
import { emsPost, IntegrationDisabled, EmsHttpError, EmsCoolingDown } from "./emsClient.js";
import type { EmsWarning } from "../lib/conductRecord.js";

/**
 * What EMS holds about one intern that DIS does not: the EMS employee id, task
 * deadlines, clock-in/out, the warning delivery trail (DM → thread → email) with
 * acknowledgements and the intern's own responses, and the ladder rules applied.
 *
 * Contract (signed POST, like every DIS → EMS call):
 *   POST /api/integrations/dis/member/record { discordId, from, to }   (YYYY-MM-DD, IST)
 *   200 {
 *     employeeId?: number | string,
 *     warnings?: EmsWarning[]           (api services/myWarnings.js shape, plus reachedAt, employeeResponse, disUid)
 *     tasks?: { id, title, kind?, dueAt, submittedAt?, status, extendedTo?, extensionReason? }[]
 *     clock?: { day, clockIn?, clockOut?, seconds? }[]          (clockIn/clockOut ISO instants)
 *     ladderRules?: string[]            (the rules as EMS has them configured, one sentence each)
 *   }
 *   404 → EMS does not offer the record (yet).
 *
 * Never throws: anything but a valid answer comes back as { available: false, reason },
 * and the record says plainly that the EMS part was not available.
 */

const iso = z.string().min(10).max(40);
const warning = z.object({
  id: z.coerce.number(),
  source: z.string().default("hr"),
  subject: z.string().default(""),
  description: z.string().default(""),
  issuedDate: z.string().nullable().default(null),
  warningNumber: z.number().nullable().default(null),
  final: z.boolean().default(false),
  withdrawn: z.boolean().default(false),
  acknowledged: z.boolean().default(false),
  acknowledgedAt: iso.nullable().default(null),
  ackDueAt: iso.nullable().default(null),
  reached: z
    .object({ dm: z.string().nullable().default(null), thread: z.string().nullable().default(null), email: z.string().nullable().default(null) })
    .default({ dm: null, thread: null, email: null }),
  reachedAt: z.object({ dm: iso.nullable().default(null), thread: iso.nullable().default(null), email: iso.nullable().default(null) }).optional(),
  employeeResponse: z.string().nullable().optional(),
  disUid: z.string().nullable().optional(),
});
const task = z.object({
  id: z.union([z.number(), z.string()]).transform(String),
  title: z.string().max(300),
  kind: z.string().max(40).optional(),
  dueAt: iso,
  submittedAt: iso.nullable().optional(),
  status: z.string().max(40),
  extendedTo: iso.nullable().optional(),
  extensionReason: z.string().max(1000).nullable().optional(),
});
const clock = z.object({
  day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  clockIn: iso.nullable().optional(),
  clockOut: iso.nullable().optional(),
  seconds: z.number().nullable().optional(),
});
const recordSchema = z.object({
  employeeId: z.union([z.number(), z.string()]).transform(String).optional(),
  warnings: z.array(z.unknown()).optional(),
  tasks: z.array(z.unknown()).optional(),
  clock: z.array(z.unknown()).optional(),
  ladderRules: z.array(z.string().max(1000)).max(50).optional(),
});

export type EmsTask = z.infer<typeof task>;
export type EmsClock = z.infer<typeof clock>;

export type EmsRecord =
  | {
      available: true;
      fetchedAt: Date;
      employeeId: string | null;
      warnings: EmsWarning[];
      tasks: EmsTask[] | null;
      clock: EmsClock[] | null;
      ladderRules: string[] | null;
      /** Items EMS sent that did not match the contract and were left out. */
      dropped: number;
    }
  | { available: false; reason: string };

/** Keep the valid items of a list; count the rest. */
function each<T>(rows: unknown[] | undefined, schema: z.ZodType<T, z.ZodTypeDef, unknown>): { ok: T[] | null; bad: number } {
  if (!rows) return { ok: null, bad: 0 };
  const ok: T[] = [];
  let bad = 0;
  for (const r of rows) {
    const p = schema.safeParse(r);
    if (p.success) ok.push(p.data);
    else bad++;
  }
  return { ok, bad };
}

export function parseEmsRecord(raw: unknown, fetchedAt = new Date()): EmsRecord {
  const p = recordSchema.safeParse(raw);
  if (!p.success) return { available: false, reason: "EMS answered in an unexpected format." };
  const w = each(p.data.warnings, warning as unknown as z.ZodType<EmsWarning, z.ZodTypeDef, unknown>);
  const t = each(p.data.tasks, task);
  const c = each(p.data.clock, clock);
  return {
    available: true,
    fetchedAt,
    employeeId: p.data.employeeId ?? null,
    warnings: w.ok ?? [],
    tasks: t.ok,
    clock: c.ok,
    ladderRules: p.data.ladderRules ?? null,
    dropped: w.bad + t.bad + c.bad,
  };
}

export async function fetchEmsRecord(
  discordId: string,
  from: string,
  to: string,
  post: typeof emsPost = emsPost
): Promise<EmsRecord> {
  try {
    const raw = await post<unknown>("/member/record", { discordId, from, to }, 15_000);
    return parseEmsRecord(raw);
  } catch (err) {
    if (err instanceof IntegrationDisabled) return { available: false, reason: "The EMS integration is not configured on this DIS instance." };
    if (err instanceof EmsCoolingDown) return { available: false, reason: "EMS calls were paused at generation time (EMS host unreachable)." };
    if (err instanceof EmsHttpError) {
      if (err.status === 404) return { available: false, reason: "EMS does not provide this record to DIS (endpoint not available)." };
      return { available: false, reason: `EMS returned HTTP ${err.status}.` };
    }
    return { available: false, reason: "EMS could not be reached at generation time." };
  }
}
