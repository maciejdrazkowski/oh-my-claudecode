// omc-lokalne: the advisor/consultant segments of renderCallCounts; the counting itself is tested in
// session-counts.test.ts.
import { describe, expect, it } from "vitest";

import { renderCallCounts } from "../../hud/elements/call-counts.js";

describe("renderCallCounts advisor and consultant segments", () => {
  it("is identical to the three-counter output when both extra counters are zero", () => {
    for (const format of ["ascii", "emoji"] as const) {
      expect(renderCallCounts(42, 7, 3, format, undefined, 0, 0)).toBe(renderCallCounts(42, 7, 3, format));
    }
    expect(renderCallCounts(0, 0, 0, "ascii", undefined, 0, 0)).toBeNull();
  });

  it("appends doradca and konsultant segments as ASCII text at the end", () => {
    expect(renderCallCounts(42, 7, 3, "ascii", undefined, 3, 2)?.endsWith("doradca 3 konsultant 2")).toBe(true);
    expect(renderCallCounts(42, 7, 3, "emoji", undefined, 1, 0)?.endsWith("doradca 1")).toBe(true);
    expect(renderCallCounts(0, 0, 0, "ascii", undefined, 0, 4)).toBe("konsultant 4");
  });
});
