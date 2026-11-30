import { describe, expect, it } from "vitest";

import { toDemoBallotSummary } from "../../src/api/demoView.js";

const districtId = "11111111-1111-4111-8111-111111111111";

describe("toDemoBallotSummary officials", () => {
  it("returns no current officials, because the demo shows the site before the terms began", () => {
    const result = toDemoBallotSummary({
      district_ids: [districtId],
      districts: [],
      elections: [],
      officials: [
        {
          office_id: "12121212-1212-4212-8212-121212121212",
          office_name: "U.S. Senator",
          district_id: districtId,
          district_name: "North Carolina",
          district_type: "statewide",
          holders: [
            {
              seat_label: "Class 2",
              candidate_id: "44444444-4444-4444-8444-444444444444",
              name: "Alex Rivera",
              party: "Republican",
              vacancy: false,
            },
          ],
        },
      ],
    });

    expect(result.officials).toEqual([]);
    expect(result.district_ids).toEqual([districtId]);
  });
});
