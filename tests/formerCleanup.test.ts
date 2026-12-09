import { describe, it, expect } from "vitest";
import { planLeftovers, type GuildPerson } from "../src/lib/formerCleanup.js";

const projects = [{ key: "alpha", name: "Alpha" }];
const current = new Set(["Alpha", "Alpha M1"]);
const person = (o: Partial<GuildPerson> = {}): GuildPerson => ({ bot: false, staff: false, roleNames: [], ...o });

describe("planLeftovers", () => {
  const rows = [
    { id: "1", project: "Alpha" }, // still exists: untouched
    { id: "2", project: " Old Proj " }, // in server → kick
    { id: "3", project: "Old Proj" }, // left already → former
    { id: "4", project: "Old Proj" }, // staff
    { id: "5", project: "Old Proj" }, // moved to Alpha (holds a current role)
    { id: "6", project: "Other Old" },
    { id: "7", project: "alpha " }, // same project, stray case/space
  ];
  const guild = new Map<string, GuildPerson>([
    ["1", person()],
    ["2", person()],
    ["4", person({ staff: true })],
    ["5", person({ roleNames: ["Alpha M1"] })],
    ["6", person({ bot: true })],
    ["7", person()],
  ]);

  it("kicks members still in the server, marks gone ones former, skips staff/bots/current-project holders", () => {
    expect(planLeftovers(rows, projects, current, guild)).toEqual([
      { id: "2", project: "Old Proj", action: "kick" },
      { id: "3", project: "Old Proj", action: "former" },
      { id: "4", project: "Old Proj", action: "skip", reason: "staff" },
      { id: "5", project: "Old Proj", action: "skip", reason: "current project" },
      { id: "6", project: "Other Old", action: "skip", reason: "bot" },
    ]);
  });

  it("acts only on the named old projects", () => {
    expect(planLeftovers(rows, projects, current, guild, new Set(["Other Old"])).map((a) => a.id)).toEqual(["6"]);
  });
});
