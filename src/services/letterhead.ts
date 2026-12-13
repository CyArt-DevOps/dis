import { emsPost } from "./emsClient.js";
import { describeEmsError } from "../lib/emsErrors.js";

/**
 * The EMS "Letter Head" (ongoing-internship certificate) for an intern's ticket: EMS fills it from its own records,
 * logs it in Documents → Logs like a letter HR makes, and returns the PDF (api/services/disLetterhead.js).
 * Never throws: when EMS cannot be asked, the result is "unavailable" with a body-free reason.
 */
export type LetterheadResult =
  | { result: "ok"; filename: string; pdf: Buffer; values?: Record<string, string> }
  | { result: "needs"; missing: ("gender" | "domain")[]; domains: string[] }
  | { result: "not_found" | "not_intern" | "not_current" | "no_start_date" | "not_started" | "off" | "unavailable"; message: string };

const NO_REASON: Record<string, string> = {
  not_found: "no EMS profile is linked to this Discord account",
  not_intern: "the EMS profile is not an intern profile",
  not_current: "the internship is not current in EMS",
  no_start_date: "EMS has no joining date for this intern",
  not_started: "the internship has not completed a full week yet",
  off: "Letter Head from tickets is switched off in EMS",
};

interface Raw { result?: unknown; filename?: unknown; pdfBase64?: unknown; missing?: unknown; domains?: unknown; message?: unknown; values?: unknown }

export async function requestLetterhead(input: { discordId: string; ticketRef: string; reply?: string }): Promise<LetterheadResult> {
  let r: Raw;
  try {
    // rendering takes about a second; leave room for a slow host
    r = await emsPost<Raw>("/letterhead", { discordId: input.discordId, ticketRef: input.ticketRef, reply: input.reply ?? "" }, 30_000);
  } catch (err) {
    return { result: "unavailable", message: `EMS could not be reached (${describeEmsError(err)})` };
  }
  if (r?.result === "ok" && typeof r.pdfBase64 === "string" && r.pdfBase64) {
    const pdf = Buffer.from(r.pdfBase64, "base64");
    if (pdf.subarray(0, 5).toString() !== "%PDF-") return { result: "unavailable", message: "EMS sent something that is not a PDF" };
    const filename = typeof r.filename === "string" && r.filename ? r.filename.replace(/[\\/:*?"<>|\r\n]+/g, "") : "Letter Head.pdf";
    return { result: "ok", filename, pdf, values: (r.values && typeof r.values === "object" ? r.values : undefined) as Record<string, string> | undefined };
  }
  if (r?.result === "needs" && Array.isArray(r.missing)) {
    const missing = r.missing.filter((m): m is "gender" | "domain" => m === "gender" || m === "domain");
    const domains = Array.isArray(r.domains) ? r.domains.filter((d): d is string => typeof d === "string") : [];
    if (missing.length) return { result: "needs", missing, domains };
  }
  const code = typeof r?.result === "string" && r.result in NO_REASON ? (r.result as keyof typeof NO_REASON) : null;
  if (code) return { result: code as "not_found", message: NO_REASON[code]! };
  return { result: "unavailable", message: "EMS gave no usable answer" };
}
