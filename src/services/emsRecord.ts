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
 *     warnings?: EmsWarning[]           (myWarnings shape plus reachedAt, emsNote, disUid)
 *     tasks?: { id, title, kind?, dueAt, submittedAt?, status, extendedTo?, extensionReason?, outcome?, outcomeAt?, outcomeNote? }[]
 *     clock?: { day, clockIn?, clockOut?, seconds?, late?, lateByMinutes?, status? }[]   (clockIn/clockOut ISO instants)
 *     excuses?: { id, day, kind, text, at?, status?, strikeStatus? }[]  (the intern's own explanation of a strike day)
 *     ladderRules?: string[]            (the rules as EMS has them switched on, one sentence each)
 *   }
 *   404 { message: "No EMS profile ..." } → the Discord account is not linked to EMS; any other 404 → route missing.
 * Implemented in api services/disMemberRecord.js.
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
  emsNote: z.string().nullable().optional(),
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
  // received | extended | not_completed, recorded by the lead at the deadline
  outcome: z.string().max(40).nullable().optional(),
  outcomeAt: iso.nullable().optional(),
  outcomeNote: z.string().max(1000).nullable().optional(),
});
const clock = z.object({
  day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  clockIn: iso.nullable().optional(),
  clockOut: iso.nullable().optional(),
  seconds: z.number().nullable().optional(),
  late: z.boolean().nullable().optional(),
  lateByMinutes: z.number().nullable().optional(),
  status: z.string().max(40).nullable().optional(),
});
const excuse = z.object({
  id: z.coerce.number(),
  day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  kind: z.string().max(40),
  text: z.string().max(5000),
  at: iso.nullable().optional(),
  status: z.string().max(40).nullable().optional(),
  strikeStatus: z.string().max(40).nullable().optional(),
});
const recordSchema = z.object({
  employeeId: z.union([z.number(), z.string()]).transform(String).optional(),
  warnings: z.array(z.unknown()).optional(),
  tasks: z.array(z.unknown()).optional(),
  clock: z.array(z.unknown()).optional(),
  excuses: z.array(z.unknown()).optional(),
  ladderRules: z.array(z.string().max(1000)).max(50).optional(),
});

export type EmsTask = z.infer<typeof task>;
export type EmsClock = z.infer<typeof clock>;
export type EmsExcuse = z.infer<typeof excuse>;

export type EmsRecord =
  | {
      available: true;
      fetchedAt: Date;
      employeeId: string | null;
      warnings: EmsWarning[];
      tasks: EmsTask[] | null;
      clock: EmsClock[] | null;
      excuses: EmsExcuse[] | null;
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
  const x = each(p.data.excuses, excuse);
  return {
    available: true,
    fetchedAt,
    employeeId: p.data.employeeId ?? null,
    warnings: w.ok ?? [],
    tasks: t.ok,
    clock: c.ok,
    excuses: x.ok,
    ladderRules: p.data.ladderRules ?? null,
    dropped: w.bad + t.bad + c.bad + x.bad,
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
      if (err.status === 404) {
        return /No EMS profile/i.test(err.message)
          ? { available: false, reason: "This Discord account is not linked to an EMS profile, so EMS holds no record for it." }
          : { available: false, reason: "EMS does not provide this record to DIS (endpoint not available)." };
      }
      return { available: false, reason: `EMS returned HTTP ${err.status}.` };
    }
    return { available: false, reason: "EMS could not be reached at generation time." };
  }
}
