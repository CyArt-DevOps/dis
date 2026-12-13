import { emsPost } from "./emsClient.js";
import { describeEmsError } from "../lib/emsErrors.js";
const NO_REASON = {
    not_found: "no EMS profile is linked to this Discord account",
    not_intern: "the EMS profile is not an intern profile",
    not_current: "the internship is not current in EMS",
    no_start_date: "EMS has no joining date for this intern",
    not_started: "the internship has not completed a full week yet",
    off: "Letter Head from tickets is switched off in EMS",
};
export async function requestLetterhead(input) {
    let r;
    try {
        // rendering takes about a second; leave room for a slow host
        r = await emsPost("/letterhead", { discordId: input.discordId, ticketRef: input.ticketRef, reply: input.reply ?? "" }, 30_000);
    }
    catch (err) {
        return { result: "unavailable", message: `EMS could not be reached (${describeEmsError(err)})` };
    }
    if (r?.result === "ok" && typeof r.pdfBase64 === "string" && r.pdfBase64) {
        const pdf = Buffer.from(r.pdfBase64, "base64");
        if (pdf.subarray(0, 5).toString() !== "%PDF-")
            return { result: "unavailable", message: "EMS sent something that is not a PDF" };
        const filename = typeof r.filename === "string" && r.filename ? r.filename.replace(/[\\/:*?"<>|\r\n]+/g, "") : "Letter Head.pdf";
        return { result: "ok", filename, pdf, values: (r.values && typeof r.values === "object" ? r.values : undefined) };
    }
    if (r?.result === "needs" && Array.isArray(r.missing)) {
        const missing = r.missing.filter((m) => m === "gender" || m === "domain");
        const domains = Array.isArray(r.domains) ? r.domains.filter((d) => typeof d === "string") : [];
        if (missing.length)
            return { result: "needs", missing, domains };
    }
    const code = typeof r?.result === "string" && r.result in NO_REASON ? r.result : null;
    if (code)
        return { result: code, message: NO_REASON[code] };
    return { result: "unavailable", message: "EMS gave no usable answer" };
}
//# sourceMappingURL=letterhead.js.map