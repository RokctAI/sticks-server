import { describe, expect, it } from "vitest";
import { isReference, workName, WORK_TITLE_MAX } from "./tender-words.js";

describe("what a tender is for, in words", () => {
  it.each([
    ["APPOINTMENT OF A SERVICE PROVIDER TO PROVIDE SYSTEM SUPPORT FOR A PERIOD OF THREE YEARS.", "Provide system support"],
    ["Request for Bids for Appointment of professional services for a fuel depot", "Professional services for a fuel depot"],
    ["THE APPOINTMENT OF A PANEL OF SERVICE PROVIDERS FOR OFFICE CLEANING", "Panel of service providers for office cleaning"],
    ["PROVISION OF ICT EQUIPMENT REPAIRS ON AN \u201cAS AND WHEN\u201d REQUIRED BASIS FOR 36 MONTHS", "ICT equipment repairs"],
    ["SUPPLY OF STEEL HV POLES (SANS 1019) IN EKURHULENI", "Supply of steel HV poles (SANS 1019) in Ekurhuleni"],
    ["RFP FOR THE APPOINTMENT OF CONTRACTORS FOR 5KM OF ROAD 9 KM FROM DURBAN", "5KM of road 9 km from Durban"],
    ["Supply and delivery of office furniture for the whole municipality", "Supply and delivery of office furniture for the whole municipality"],
  ])("%s", (about, name) => {
    expect(workName(about)).toBe(name);
  });

  it("writes places and the buyer as they write themselves", () => {
    expect(workName("CLEANING AT KUSILE POWER STATION FOR THE ROAD ACCIDENT FUND (RAF)", "Kusile Power Station", "Road Accident Fund (RAF)")).toBe(
      "Cleaning at Kusile Power Station for the Road Accident Fund (RAF)",
    );
  });

  it("cuts a long one between two words", () => {
    const name = workName(`Supply of ${"chairs and tables ".repeat(20)}`);
    expect(name.length).toBeLessThanOrEqual(WORK_TITLE_MAX);
    expect(name).toMatch(/(chairs|tables)\u2026$/);
  });

  it("knows a reference from a name", () => {
    for (const code of ["PR00000016361", "62 OF 2026", "GGDA/12/2026-27/EVENT MANAGEMENT", "RFQ NO-KNP 018424", ""]) expect(isReference(code)).toBe(true);
    for (const name of ["Supply of laptops", "Africa Prize for Engineering Innovation", "Build a hall"]) expect(isReference(name)).toBe(false);
  });
});
