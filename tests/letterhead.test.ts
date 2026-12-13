import { describe, it, expect, vi, beforeEach } from "vitest";

// requestLetterhead: the EMS answer becomes a PDF Buffer or a reason; never throws.
const emsPost = vi.fn();
vi.mock("../src/services/emsClient.js", () => ({ emsPost }));
const { requestLetterhead } = await import("../src/services/letterhead.js");

const pdf64 = Buffer.from("%PDF-1.3 x").toString("base64");
const ask = () => requestLetterhead({ discordId: "1434835803451818038", ticketRef: "7", reply: "she" });

describe("requestLetterhead", () => {
  beforeEach(() => { emsPost.mockReset(); });
  it("ok → Buffer + safe filename; the call is signed POST /letterhead with a long timeout", async () => {
    emsPost.mockResolvedValue({ result: "ok", filename: "Letter Head - A/B.pdf", pdfBase64: pdf64, values: { Weeks: "21" } });
    const r = await ask();
    expect(emsPost).toHaveBeenCalledWith("/letterhead", { discordId: "1434835803451818038", ticketRef: "7", reply: "she" }, 30_000);
    expect(r).toMatchObject({ result: "ok", filename: "Letter Head - AB.pdf", values: { Weeks: "21" } });
    expect((r as { pdf: Buffer }).pdf.subarray(0, 5).toString()).toBe("%PDF-");
  });
  it("not a PDF → unavailable", async () => {
    emsPost.mockResolvedValue({ result: "ok", filename: "x.pdf", pdfBase64: Buffer.from("<html>").toString("base64") });
    expect((await ask()).result).toBe("unavailable");
  });
  it("needs → only known fields", async () => {
    emsPost.mockResolvedValue({ result: "needs", missing: ["gender", "evil"], domains: ["VAPT", 3] });
    expect(await ask()).toEqual({ result: "needs", missing: ["gender"], domains: ["VAPT"] });
  });
  it("EMS reasons are kept, in our words", async () => {
    emsPost.mockResolvedValue({ result: "not_current", message: "whatever" });
    expect(await ask()).toEqual({ result: "not_current", message: "the internship is not current in EMS" });
  });
  it("EMS down → unavailable with a body-free reason", async () => {
    emsPost.mockImplementation(async () => { throw Object.assign(new Error("secret body"), { name: "TimeoutError" }); });
    expect(await ask()).toEqual({ result: "unavailable", message: "EMS could not be reached (timeout)" });
  });
});
