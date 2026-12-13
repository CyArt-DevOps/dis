import { describe, it, expect, vi, beforeEach } from "vitest";

// requestCompletion (hrbot D6): the EMS answer becomes a PDF Buffer, a question, "not eligible" or a reason; never throws.
const emsPost = vi.fn();
vi.mock("../src/services/emsClient.js", () => ({ emsPost }));
const { requestCompletion } = await import("../src/services/completion.js");

const pdf64 = Buffer.from("%PDF-1.7 x").toString("base64");
const ask = () => requestCompletion({ discordId: "1434835803451818038", ticketRef: "7", reply: "she" });

describe("requestCompletion", () => {
  beforeEach(() => { emsPost.mockReset(); });
  it("ok → Buffer + safe filename; signed POST /completion with a long timeout", async () => {
    emsPost.mockResolvedValue({ result: "ok", filename: "Completion Certificate - A/B.pdf", pdfBase64: pdf64, reissued: true });
    const r = await ask();
    expect(emsPost).toHaveBeenCalledWith("/completion", { discordId: "1434835803451818038", ticketRef: "7", reply: "she" }, 30_000);
    expect(r).toMatchObject({ result: "ok", filename: "Completion Certificate - AB.pdf", reissued: true });
    expect((r as { pdf: Buffer }).pdf.subarray(0, 5).toString()).toBe("%PDF-");
  });
  it("not a PDF → unavailable", async () => {
    emsPost.mockResolvedValue({ result: "ok", pdfBase64: Buffer.from("<html>").toString("base64") });
    expect((await ask()).result).toBe("unavailable");
  });
  it("needs → only known fields", async () => {
    emsPost.mockResolvedValue({ result: "needs", missing: ["gender", "evil"], domains: ["VAPT", 3] });
    expect(await ask()).toEqual({ result: "needs", missing: ["gender"], domains: ["VAPT"] });
  });
  it("not_eligible → project names only (strings, at most 5)", async () => {
    emsPost.mockResolvedValue({ result: "not_eligible", projects: ["Op Sour", 4, "A", "B", "C", "D", "E"] });
    const r = await ask();
    expect(r).toMatchObject({ result: "not_eligible", projects: ["Op Sour", "A", "B", "C", "D"] });
  });
  it("EMS reasons are kept, in our words; unknown → unavailable", async () => {
    emsPost.mockResolvedValue({ result: "not_complete", message: "whatever" });
    expect(await ask()).toEqual({ result: "not_complete", message: "none of the intern's projects is marked Complete in EMS" });
    emsPost.mockResolvedValue({ result: "no_cin" });
    expect((await ask()).result).toBe("no_cin");
    emsPost.mockResolvedValue({ result: "weird" });
    expect((await ask()).result).toBe("unavailable");
  });
  it("EMS down → unavailable with a body-free reason", async () => {
    emsPost.mockImplementation(async () => { throw Object.assign(new Error("secret body"), { name: "TimeoutError" }); });
    expect(await ask()).toEqual({ result: "unavailable", message: "EMS could not be reached (timeout)" });
  });
});
