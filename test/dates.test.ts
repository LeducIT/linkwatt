import { describe, expect, it } from "vitest";
import { addDays, eachDate, startOfWeek, stepMinutes } from "../src/dates";

describe("dates", () => {
  it("adds days across month boundaries", () => {
    expect(addDays("2026-01-31", 1)).toBe("2026-02-01");
    expect(addDays("2026-03-01", -1)).toBe("2026-02-28");
  });

  it("lists an exclusive end range", () => {
    expect(eachDate("2026-05-01", "2026-05-04")).toEqual(["2026-05-01", "2026-05-02", "2026-05-03"]);
  });

  it("starts weeks on Monday", () => {
    expect(startOfWeek("2026-05-03")).toBe("2026-04-27");
  });

  it("parses Enedis step codes", () => {
    expect(stepMinutes("PT30M")).toBe(30);
    expect(stepMinutes("PT60M")).toBe(60);
    expect(stepMinutes("PT1H")).toBe(60);
  });
});
