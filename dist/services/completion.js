import { emsPost } from "./emsClient.js";
import { describeEmsError } from "../lib/emsErrors.js";
const NO_REASON = {
    not_complete: "none of the intern's projects is marked Complete in EMS",
    not_found: "no EMS profile is linked to this Discord account",
    not_intern: "the EMS profile is not an intern profile",
    no_email: "EMS has no email for this intern",
    no_start_date: "EMS has no joining date for this intern",
    no_cin: "no CINs are left in the EMS pool (the Super Admin must add more)",
    off: "the Completion Certificate from tickets is switched off in EMS",
};
export async function requestCompletion(input) {
    let r;
    try {
        r = await emsPost("/completion", { discordId: input.discordId, ticketRef: input.ticketRef, reply: input.reply ?? "" }, 30_000);
    }
    catch (err) {
        return { result: "unavailable", message: `EMS could not be reached (${describeEmsError(err)})` };
    }
    if (r?.result === "ok" && typeof r.pdfBase64 === "string" && r.pdfBase64) {
        const pdf = Buffer.from(r.pdfBase64, "base64");
        if (pdf.subarray(0, 5).toString() !== "%PDF-")
            return { result: "unavailable", message: "EMS sent something that is not a PDF" };
        const filename = typeof r.filename === "string" && r.filename ? r.filename.replace(/[\\/:*?"<>|\r\n]+/g, "") : "Completion Certificate.pdf";
        return { result: "ok", filename, pdf, reissued: r.reissued === true };
    }
    if (r?.result === "needs" && Array.isArray(r.missing)) {
        const missing = r.missing.filter((m) => m === "gender" || m === "domain");
        const domains = Array.isArray(r.domains) ? r.domains.filter((d) => typeof d === "string") : [];
        if (missing.length)
            return { result: "needs", missing, domains };
    }
    if (r?.result === "pending_mark") {
        const projects = Array.isArray(r.projects) ? r.projects.filter((p) => typeof p === "string").slice(0, 5) : [];
        return { result: "pending_mark", projects, message: "the Manager has not marked the project submission yet" };
    }
    if (r?.result === "extension") {
        const projects = Array.isArray(r.projects) ? r.projects.filter((p) => typeof p === "string").slice(0, 5) : [];
        const until = typeof r.until === "string" && /^\d{4}-\d{2}-\d{2}/.test(r.until) ? r.until.slice(0, 10) : null;
        return { result: "extension", projects, until, message: "the project submission is Incomplete; the intern is in the 1-week extension" };
    }
    if (r?.result === "not_eligible") {
        const projects = Array.isArray(r.projects) ? r.projects.filter((p) => typeof p === "string").slice(0, 5) : [];
        if (r.refused === true)
            return { result: "not_eligible", projects, refused: true, message: "the submission was incomplete after the extension and the certificate was not given" };
        return { result: "not_eligible", projects, message: "the project is Complete but the intern is not marked present in the Final Handover Meeting" };
    }
    const code = typeof r?.result === "string" && r.result in NO_REASON ? r.result : null;
    if (code)
        return { result: code, message: NO_REASON[code] };
    return { result: "unavailable", message: "EMS gave no usable answer" };
}
//# sourceMappingURL=completion.js.map