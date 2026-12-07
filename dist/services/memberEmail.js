import { emsPost } from "./emsClient.js";
export async function memberEmail(discordId, tenureEmail) {
    let emsUnavailable = false;
    try {
        const r = await emsPost("/member/email", { discordId });
        if (typeof r?.email === "string" && r.email) {
            return { email: r.email, source: r.source === "portal" ? "portal" : "roster" };
        }
    }
    catch {
        emsUnavailable = true;
    }
    const t = await tenureEmail(discordId).catch(() => null);
    if (t)
        return { email: t, source: "tenure", ...(emsUnavailable ? { emsUnavailable } : {}) };
    return { email: null, source: null, ...(emsUnavailable ? { emsUnavailable } : {}) };
}
//# sourceMappingURL=memberEmail.js.map