import { describe, expect, it } from "vitest";
import { COMPANY_TEMPLATES } from "./company-templates.generated.js";
import { PRESET_TEAMS, presetSpawnKey } from "./preset-team-list.js";
import { PULSAR_AREAS, pulsarRequest } from "./pulsar-plugin-docs.js";
import {
  accessApprovalOn, accessCard, beyond, CHIEF, groupOf, GROUPS, inPlan, itemsOf, type Job, jobAccess, JOBS, join, meet, ownerName, ownSetUp, readAccess,
  recordTypesOf, same,
} from "./record-access.js";
import { ROLE_PACKS } from "./role-packs.generated.js";
import { TITLE_ROLES } from "./stick-training.js";

const job = (description: string, more: Partial<Job> = {}): Job => ({ spawnKey: null, parentBotId: null, description, ...more });
const chief = { spawnKey: "chief-of-staff:abc", description: "Chief of Staff" };

describe("which records a Stick's job needs (queue item 332)", () => {
  it("has an answer for every job we train for, in groups that exist", () => {
    expect(Object.keys(JOBS).sort()).toEqual(Object.keys(ROLE_PACKS).filter((r) => r !== "Stick").sort());
    for (const role of new Set(TITLE_ROLES.values())) expect(JOBS[role], role).toBeDefined();
    for (const [role, access] of Object.entries(JOBS)) expect(readAccess(access), role).toEqual(access);
  });

  // The same list as core pulsar/stick_access.py GROUPS; a record type in one and not the other is refused by Pulsar.
  it("puts every record type of the Pulsar tools in one group, and the plan in none", () => {
    expect(Object.fromEntries(GROUPS.map((g) => [g, recordTypesOf(g).sort()]))).toEqual({
      customers: ["Appointment", "Campaign", "Contact", "Contract", "Customer", "Lead", "Opportunity", "Prospect"],
      sales: ["Quotation", "Sales Order"],
      invoices: ["Payment Entry", "Purchase Invoice", "Sales Invoice"],
      stock: ["Delivery Note", "Item", "Purchase Receipt", "Stock Entry"],
      staff: ["Attendance", "Employee", "Leave Application"],
      projects: ["Project", "Task", "Timesheet"],
      making: ["Asset", "BOM", "Job Card", "Subcontracting Order", "Work Order"],
      maintenance: ["Maintenance Schedule", "Maintenance Visit", "Warranty Claim"],
      quality: ["Non Conformance", "Quality Goal", "Quality Inspection"],
      lessons: ["Course Chapter", "Course Lesson", "LMS Announcement", "LMS Course", "LMS Plan", "LMS Tutor Catalog"],
      loans: ["Loan", "Loan Demand", "Loan Disbursement", "Loan Product", "Loan Repayment"],
    });
    for (const [area, { doctypes }] of Object.entries(PULSAR_AREAS)) {
      for (const d of doctypes) expect(groupOf(d) === undefined, d).toBe(area === "plan");
    }
  });

  it("goes by the job title, however the Stick was hired", () => {
    const hired = { parentBotId: "hr", parent: { spawnKey: null, description: "HR\nHires the team" } };
    expect(jobAccess(job("Bookkeeper\nCaptures invoices (She/her)", hired))).toEqual({ invoices: "change", customers: "look", sales: "look" });
    expect(jobAccess(job("Cashier"))).toEqual(jobAccess(job("Senior cashier (He/him)")));
    expect(jobAccess(job("Stock Manager"))).toEqual({ stock: "change", sales: "look" });
    for (const t of COMPANY_TEMPLATES) for (const seat of t.team.slice(1)) expect(jobAccess(job(seat.title)), seat.title).toBeDefined();
    expect(jobAccess(job("Beekeeper"))).toBeUndefined();
    expect(jobAccess(job(""))).toBeUndefined();
  });

  it("lessons and loans come only with a planned team, to read, and never with a pupil's or an applicant's own details", () => {
    for (const [title, access] of [...Object.entries(JOBS), ["chief", CHIEF] as const]) expect(access.lessons ?? access.loans, title).toBeUndefined();
    const planned = (tenant: string, key: string, title: string) => jobAccess(job(`${title}\nDoes it (He/him)`, { spawnKey: presetSpawnKey(tenant, key, "s1"), parentBotId: "c", parent: chief }));
    expect(planned("supacharge", "lesson-keeper", "Lesson keeper")).toEqual({ lessons: "look" });
    expect(planned("supacharge", "brand", "Brand and marketing")).toEqual({ lessons: "look" });
    expect(planned("polaris", "compliance", "Compliance officer")).toEqual({ loans: "look" });
    // Given another job, it opens what that job needs; and nobody gets there by the title or a key of their own.
    expect(planned("supacharge", "lesson-keeper", "Bookkeeper")).toEqual(JOBS["Accounts User"]);
    expect(planned("acme", "lesson-keeper", "Lesson keeper")).toBeUndefined();
    expect(jobAccess(job("Lesson keeper"))).toBeUndefined();
    for (const { members } of Object.values(PRESET_TEAMS)) for (const m of members) {
      expect(readAccess(m.access), m.role).toEqual(m.access);
      expect([m.access.lessons, m.access.loans], m.role).not.toContain("change");
    }
    // Pulsar, not the plan's list of plugins, says whether the business has them.
    expect(inPlan({ lessons: "look", invoices: "look" }, () => false)).toEqual({ lessons: "look" });
    for (const secret of ["Loan Application", "LMS Student Profile", "LMS Child Profile", "LMS Homework Question", "LMS Partner Link"]) expect(groupOf(secret), secret).toBeUndefined();
    for (const [area, doctype] of [["lms", "Course Lesson"], ["lending", "Loan"]] as const) {
      expect(pulsarRequest(area, "find", new URLSearchParams({ doctype }), {}).method).toBe("GET");
      for (const op of ["create", "update", "submit"]) expect(() => pulsarRequest(area, op, new URLSearchParams(), { doctype, name: "x", fields: {} })).toThrow(/never change/);
    }
  });

  it("gives a chief of staff a wide view without staff records, and its second job's records too", () => {
    expect(CHIEF.staff).toBeUndefined();
    expect(jobAccess({ ...chief, parentBotId: null })).toEqual(CHIEF);
    expect(jobAccess(job("Chief of Staff · Cashier"))).toEqual(join(CHIEF, JOBS["Sales User"]!));
    expect(jobAccess(job("Cashier"))).toEqual(JOBS["Sales User"]);
    expect(jobAccess(job("Chief of Staff · Beekeeper"))).toEqual(CHIEF);
  });

  it("gives the HR Stick staff records only, and a Stick no wider job for calling itself one", () => {
    expect(jobAccess(job("HR\nHires the team", { parentBotId: "c", parent: chief }))).toEqual({ staff: "change" });
    // A chief of staff made by another Stick is an ordinary Stick (hiring.ts), with a title we have no job for.
    expect(jobAccess(job("Chief of Staff", { parentBotId: "x", parent: { spawnKey: null, description: "Cashier" } }))).toBeUndefined();
  });

  it("opens staff records for the people jobs only", () => {
    expect(Object.entries(JOBS).filter(([, a]) => a.staff).map(([r]) => r)).toEqual(["HR User", "HR Manager"]);
  });
});

describe("which Sticks keep a set-up of their own", () => {
  const stick = (spawnKey: string | null, more = {}) => ({ spawnKey, parentBotId: null, hubTeam: false, ...more });
  it("the platform's own Sticks do; hired ones and the kept chief of staff do not", () => {
    expect(ownSetUp(stick("sticks-onboarding:abc"))).toBe(true);
    expect(ownSetUp(stick(null, { hubTeam: true }))).toBe(true);
    expect(ownSetUp(stick("chief-of-staff:abc"))).toBe(false);
    expect(ownSetUp(stick(null))).toBe(false);
    expect(ownSetUp(stick(null, { parentBotId: "hr" }))).toBe(false);
  });
  it("a key like the platform's on a Stick another Stick made changes nothing", () => {
    expect(ownSetUp(stick("sticks-onboarding:abc", { parentBotId: "hr" }))).toBe(false);
  });
});

describe("the arithmetic", () => {
  const a = { invoices: "change", stock: "look" } as const;
  const b = { invoices: "look", staff: "look" } as const;
  it("joins, meets and compares by level", () => {
    expect(join(a, b)).toEqual({ invoices: "change", stock: "look", staff: "look" });
    expect(meet(a, b)).toEqual({ invoices: "look" });
    expect(beyond(a, b)).toEqual({ invoices: "change", stock: "look" });
    expect(beyond(b, a)).toEqual({ staff: "look" });
    expect(same(a, { stock: "look", invoices: "change" })).toBe(true);
    expect(same(a, b)).toBe(false);
  });
  it("reads only known groups and levels", () => {
    expect(readAccess({ invoices: "change", everything: "change", stock: "own", staff: ["look"] })).toEqual({ invoices: "change" });
    for (const v of [null, undefined, "invoices", 7, []]) expect(readAccess(v)).toEqual({});
  });
  it("leaves out what the plan has no part for; customers come with either plugin that has them", () => {
    expect(inPlan(JOBS["Accounts User"]!, (p) => p === "pulsar-accounts")).toEqual({ invoices: "change" });
    expect(inPlan(JOBS["Accounts User"]!, (p) => p === "pulsar-selling")).toEqual({ customers: "look", sales: "look" });
  });
  it("is off unless switched on", () => {
    expect(accessApprovalOn({})).toBe(false);
    expect(accessApprovalOn({ STICKS_ACCESS_APPROVAL: "0" })).toBe(false);
    expect(accessApprovalOn({ STICKS_ACCESS_APPROVAL: "1" })).toBe(true);
  });
});

describe("the card", () => {
  it("says who, what and what happens until the yes, and carries the same list for the app", () => {
    const { text, detail } = accessCard("Thandi", "Bookkeeper", JOBS["Accounts User"]!);
    expect(text).toBe(
      "May Thandi (Bookkeeper) open these records?\nLook at and change: invoices and payments.\n" +
        "Look at only: customers, contacts and leads; quotes and sales orders.\nUntil you say yes, Thandi can't open them.",
    );
    expect(JSON.parse(detail)).toEqual({ record_access: { name: "Thandi", job: "Bookkeeper", access: itemsOf(JOBS["Accounts User"]!) } });
    expect(itemsOf(JOBS["Accounts User"]!)).toEqual([
      { group: "customers", level: "look" },
      { group: "sales", level: "look" },
      { group: "invoices", level: "change" },
    ]);
  });
});

describe("who may answer", () => {
  const members = (rows: Array<{ userId: string; role: string }>) => async () => rows;
  it("the owner, never an admin beside an owner", async () => {
    const q = members([{ userId: "acme/thabo@acme.co", role: "owner" }, { userId: "acme/pat@acme.co", role: "admin" }]);
    expect(await ownerName(q, "o", "acme/thabo@acme.co")).toBe("thabo@acme.co");
    expect(await ownerName(q, "o", "acme/pat@acme.co")).toBeUndefined();
    expect(await ownerName(q, "o", "globex/thabo@acme.co")).toBeUndefined();
  });
  it("an admin where no owner is on record; the sign-up conversation's own person is not one", async () => {
    const q = members([{ userId: "onboarding-abc", role: "owner" }, { userId: "acme/pat@acme.co", role: "admin" }, { userId: "acme/sam@acme.co", role: "member" }]);
    expect(await ownerName(q, "o", "acme/pat@acme.co")).toBe("pat@acme.co");
    expect(await ownerName(q, "o", "acme/sam@acme.co")).toBeUndefined();
    expect(await ownerName(q, "o", "onboarding-abc")).toBeUndefined();
  });
});
