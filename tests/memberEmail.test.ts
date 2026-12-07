import { describe, it, expect, vi, beforeEach } from "vitest";

// Profile email: EMS first (portal, then roster), Tenure form as fallback, never throws.
const emsPost = vi.fn();
vi.mock("../src/services/emsClient.js", () => ({ emsPost: (...a: unknown[]) => emsPost(...a) }));
const { memberEmail } = await import("../src/services/memberEmail.js");

const ID = "100000000000000001";
const noTenure = async () => null;

beforeEach(() => {
  emsPost.mockReset();
});

describe("memberEmail", () => {
  it("asks EMS /member/email and returns the portal email", async () => {
    emsPost.mockResolvedValue({ email: "asha@portal.test", source: "portal" });
    expect(await memberEmail(ID, noTenure)).toEqual({ email: "asha@portal.test", source: "portal" });
    expect(emsPost.mock.calls).toEqual([["/member/email", { discordId: ID }]]);
  });

  it("roster email keeps source roster", async () => {
    emsPost.mockResolvedValue({ email: "ravi@form.test", source: "roster" });
    expect(await memberEmail(ID, noTenure)).toEqual({ email: "ravi@form.test", source: "roster" });
  });

  it("EMS has none → Tenure form email", async () => {
    emsPost.mockResolvedValue({ email: null, source: null });
    expect(await memberEmail(ID, async () => "t@tenure.test")).toEqual({ email: "t@tenure.test", source: "tenure" });
  });

  it("EMS down → Tenure email, flagged unavailable", async () => {
    emsPost.mockImplementation(async () => { throw new Error("timeout"); });
    expect(await memberEmail(ID, async () => "t@tenure.test")).toEqual({ email: "t@tenure.test", source: "tenure", emsUnavailable: true });
  });

  it("EMS down and no tenure (or tenure lookup fails) → null, never throws", async () => {
    emsPost.mockImplementation(async () => { throw new Error("404"); });
    expect(await memberEmail(ID, noTenure)).toEqual({ email: null, source: null, emsUnavailable: true });
    expect(await memberEmail(ID, async () => { throw new Error("db"); })).toEqual({ email: null, source: null, emsUnavailable: true });
  });
});
