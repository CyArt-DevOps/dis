import { emsPost } from "./emsClient.js";

/**
 * Email shown on a dashboard profile (HR token only, like the Tenure list). EMS answers from the linked
 * portal account, else the roster form; if EMS has none or can't be reached, the Tenure Completed form
 * email is used. Never throws: the profile page must not break because EMS is down.
 */
export type EmailSource = "portal" | "roster" | "tenure";
export interface MemberEmail {
  email: string | null;
  source: EmailSource | null;
  /** Set when EMS could not be asked (integration off, cooling down, old api, timeout). */
  emsUnavailable?: boolean;
}

export async function memberEmail(
  discordId: string,
  tenureEmail: (id: string) => Promise<string | null>
): Promise<MemberEmail> {
  let emsUnavailable = false;
  try {
    const r = await emsPost<{ email?: unknown; source?: unknown }>("/member/email", { discordId });
    if (typeof r?.email === "string" && r.email) {
      return { email: r.email, source: r.source === "portal" ? "portal" : "roster" };
    }
  } catch {
    emsUnavailable = true;
  }
  const t = await tenureEmail(discordId).catch(() => null);
  if (t) return { email: t, source: "tenure", ...(emsUnavailable ? { emsUnavailable } : {}) };
  return { email: null, source: null, ...(emsUnavailable ? { emsUnavailable } : {}) };
}
