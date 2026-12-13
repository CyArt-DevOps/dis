// User 2026-12-14: an intern not on the roster links by a code emailed to their EMS address, then gets the login.
import { describe, expect, it } from "vitest";
import { rosterComponents, rosterMessage } from "../src/services/rosterLink.js";
import { LINK_IDS, confirmMessage } from "../src/services/emsLink.js";

describe("claim by emailed code", () => {
  it("code_sent says where the code went and offers Enter code", () => {
    const r = { status: "code_sent", maskedEmail: "a***@example.com" };
    expect(rosterMessage(r)).toContain("6-digit code was emailed");
    const rows = rosterComponents(r);
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows[0].toJSON())).toContain(LINK_IDS.enterCode);
  });

  it("a linked intern who never signed in sees the portal login; others the plain welcome", () => {
    const withLogin = confirmMessage({ status: "linked", name: "Asha", email: "asha@example.com", password: "Tmp-12345", portalUrl: "https://ems.cyart.io", expiresHours: 48 });
    expect(withLogin).toContain("Temporary password: `Tmp-12345`");
    expect(withLogin).toContain("asha@example.com");
    expect(confirmMessage({ status: "linked", name: "Asha" })).not.toContain("password");
  });
});
