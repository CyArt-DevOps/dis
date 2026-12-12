import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { findDates, readCertificate, readTimetable, restPeriod } from "../src/ai/leaveDocRules.js";
import { LiteParseOcr, ocrTextFrom, type OcrText } from "../src/ai/ocr.js";

const ocr = (text: string, confidence = 0.97): OcrText => ({
  text, lines: text.split("\n").map((t) => ({ text: t, confidence })), confidence, chars: text.replace(/\s/g, "").length,
});

describe("findDates (day-first)", () => {
  it("reads numeric, textual and ISO dates", () => {
    const t = "on 04/12/2026, 5-12-26, 06.12.2026, 7th Dec 2026, December 8, 2026, 2026-12-09 and 10 December";
    expect(findDates(t, 2026).map((d) => d.date)).toEqual(["2026-12-04", "2026-12-05", "2026-12-06", "2026-12-07", "2026-12-08", "2026-12-09", "2026-12-10"]);
  });
  it("rejects impossible dates and leaves yearless dates alone without a hint", () => {
    expect(findDates("31/02/2026 and 15 Dec").map((d) => d.date)).toEqual([]);
  });
});

describe("restPeriod", () => {
  it("from A to B, ignoring the issue date", () => {
    expect(restPeriod("Date: 08/12/2026. Advised rest from 04/12/2026 to 07/12/2026.")).toEqual({ from: "2026-12-04", to: "2026-12-07" });
  });
  it("A - B and textual", () => {
    expect(restPeriod("rest 4th Dec 2026 – 6th Dec 2026")).toEqual({ from: "2026-12-04", to: "2026-12-06" });
  });
  it("N days from A, and from A for N days", () => {
    expect(restPeriod("advised rest for 3 (three) days from 04/12/2026")).toEqual({ from: "2026-12-04", to: "2026-12-06" });
    expect(restPeriod("unfit for duty w.e.f. 04/12/2026 for 2 days")).toEqual({ from: "2026-12-04", to: "2026-12-05" });
  });
  it("no period → null", () => expect(restPeriod("Date: 08/12/2026")).toBeNull());
  it.each([
    ["4th to 7th December 2026 rest", { from: "2026-12-04", to: "2026-12-07" }],
    ["advised bed rest 4-6 Dec 2026", { from: "2026-12-04", to: "2026-12-06" }],
    ["certificate valid from 01/04/2026 to 31/03/2027", null],
    ["Tab. Paracetamol for 5 days from 04/12/2026", null],
    ["Date: 01/12/2026. He is unfit for duty from 04/12/2026 to 05/12/2026", { from: "2026-12-04", to: "2026-12-05" }],
  ])("%s", (t, want) => expect(restPeriod(t, 2026)).toEqual(want));
});

describe("readCertificate / readTimetable", () => {
  const CERT = "CITY CARE HOSPITAL, PUNE\nDr. Anil Mehta, MBBS, MD Reg. No. MMC/2011/04567\nMEDICAL CERTIFICATE\nDate: 08/12/2026\nThis is to certify that Ms. Riya Sharma was under my treatment and is advised complete rest\nfrom 04/12/2026 to 07/12/2026 (4 days).";
  it("extracts the fields the decision needs", () => {
    expect(readCertificate(ocr(CERT), "Riya Sharma")).toEqual({
      isMedicalCertificate: true, patientName: "riya sharma", nameMatches: "yes", coversFrom: "2026-12-04", coversTo: "2026-12-07",
      doctorOrClinic: "CITY CARE HOSPITAL, PUNE", registrationNumber: "MMC/2011/04567", legible: true,
    });
  });
  it("name: no when sure, unclear when not", () => {
    expect(readCertificate(ocr(CERT), "Rahul Kumar").nameMatches).toBe("no");
    expect(readCertificate(ocr(CERT, 0.7), "Rahul Kumar").nameMatches).toBe("unclear");
    expect(readCertificate(ocr(CERT), "Riya Sharmaa").nameMatches).toBe("yes");
  });
  it.each([
    ["Registered Medical Practitioner\nDr. A. Rao  Regn. No. 45821", "45821"],
    ["Regards, Dr Rao. Reg No: KMC-12345", "KMC-12345"],
    ["regular checkup", ""],
  ])("registration number: %s", (t, want) => expect(readCertificate(ocr(`MEDICAL CERTIFICATE rest advised ${t}`)).registrationNumber).toBe(want));
  it("Ms. is not a doctor; a blank name on a sure read is unclear, another printed name is no", () => {
    expect(readCertificate(ocr("This is to certify that Ms. Riya Sharma needs rest")).doctorOrClinic).toBe("");
    const blank = "CITY CARE HOSPITAL\nDr. Anil Mehta MBBS\nMEDICAL CERTIFICATE\nThis is to certify that ______ is advised rest from 04/12/2026 to 05/12/2026";
    expect(readCertificate(ocr(blank, 0.99), "Rahul Kumar").nameMatches).toBe("unclear");
    expect(readCertificate(ocr(CERT), "Rahul Kumar")).toMatchObject({ nameMatches: "no", patientName: "Riya Sharma" });
  });
  it("a timetable is not a certificate", () => {
    expect(readCertificate(ocr("University Examination Time Table 15/12/2026 Machine Learning")).isMedicalCertificate).toBe(false);
  });
  it("timetable: every exam date, yearless dates take the leave year", () => {
    const t = readTimetable(ocr("PUNE UNIVERSITY\nExamination Time Table Nov-Dec 2026\n15 Dec Machine Learning\n17/12 Cloud Computing\n19/12/2026 Cyber Security"), 2026);
    expect(t).toEqual({ isExamTimetable: true, examDates: ["2026-12-15", "2026-12-17", "2026-12-19"], legible: true });
  });
  it("ocrTextFrom weights confidence by characters; native PDF text counts as 1", () => {
    const t = ocrTextFrom({ pages: [{ text: "", textItems: [{ text: "aaaa", confidence: 0.5 }, { text: "bbbbbbbbbbbb" }] }] });
    expect(t.confidence).toBeCloseTo((4 * 0.5 + 12) / 16);
  });
});

// Real OCRia-nano run on synthetic printed samples; skipped where the model is not pulled.
const { models } = await import("@llamaindex/liteparse");
const pulled = (() => { try { return models.list().some((m) => m.name.startsWith("ocria-nano") && m.complete); } catch { return false; } })();

describe.skipIf(!pulled)("OCRia-nano on sample files", () => {
  const reader = new LiteParseOcr();
  const fx = (n: string) => readFileSync(new URL(`./fixtures/ocr/${n}`, import.meta.url));
  it("medical certificate", async () => {
    const c = readCertificate(await reader.read(fx("medical.jpg")), "Riya Sharma");
    expect(c).toMatchObject({ isMedicalCertificate: true, nameMatches: "yes", coversFrom: "2026-12-04", coversTo: "2026-12-07", registrationNumber: "MMC/2011/04567", legible: true });
  }, 60_000);
  it("exam timetable", async () => {
    const t = readTimetable(await reader.read(fx("timetable.png")), 2026);
    expect(t).toEqual({ isExamTimetable: true, examDates: ["2026-12-15", "2026-12-17", "2026-12-19"], legible: true });
  }, 60_000);
});
