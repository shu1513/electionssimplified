import { describe, expect, it } from "vitest";
import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { formatDistrictName, type CurrentOfficialEntry } from "@voteapp/api-client";
import { CurrentOfficialsSection } from "./CurrentOfficialsSection";
import { renderRoutes } from "../test/render";

const BACK_TO = { path: "/ballot?d=d-1", label: "All elections" };

const SENATE: CurrentOfficialEntry = {
  office_id: "o-sen",
  office_name: "U.S. Senator",
  district_id: "d-nc",
  district_name: "North Carolina",
  district_type: "statewide",
  holders: [
    { seat_label: "Class 2", candidate_id: "c-1", name: "Alex Rivera", party: "Republican", vacancy: false },
    { seat_label: "Class 3", candidate_id: "c-2", name: "Jordan Lee", party: "Republican", vacancy: false },
  ],
};
const GOVERNOR: CurrentOfficialEntry = {
  office_id: "o-gov",
  office_name: "Governor",
  district_id: "d-nc",
  district_name: "North Carolina",
  district_type: "statewide",
  holders: [{ seat_label: "", candidate_id: "c-3", name: "Sam Patel", party: "Democratic", vacancy: false }],
};
const HOUSE: CurrentOfficialEntry = {
  office_id: "o-house",
  office_name: "U.S. Representative",
  district_id: "d-cd4",
  district_name: "Congressional District 4",
  district_type: "congressional",
  holders: [{ seat_label: "", candidate_id: null, name: null, party: null, vacancy: true }],
};
// A district seat names its district; a statewide office does not.
const HOUSE_LABEL = `U.S. Representative · ${formatDistrictName("Congressional District 4")}`;

function renderSection(officials: CurrentOfficialEntry[] | undefined) {
  return renderRoutes(
    [
      { path: "/", element: <CurrentOfficialsSection officials={officials} backTo={BACK_TO} /> },
      { path: "/offices/:officeId/districts/:districtId", element: <p /> },
    ],
    "/"
  );
}

describe("CurrentOfficialsSection", () => {
  it("renders each office with its holder's name and party", () => {
    renderSection([SENATE, GOVERNOR, HOUSE]);

    expect(screen.getByRole("heading", { name: "Current officials" })).toBeInTheDocument();
    const governor = screen.getByRole("link", { name: "Governor" }).closest("li");
    expect(governor).toHaveTextContent("Governor — Sam Patel (Democratic)");
    expect(screen.getByRole("link", { name: HOUSE_LABEL })).toBeInTheDocument();
  });

  it("lists every holder under an office with more than one", () => {
    renderSection([SENATE, GOVERNOR]);

    const senate = screen.getByRole("link", { name: "U.S. Senator" }).closest("li") as HTMLElement;
    const holders = within(senate).getAllByRole("listitem");
    expect(holders).toHaveLength(2);
    expect(holders[0]).toHaveTextContent("Alex Rivera (Republican)");
    expect(holders[1]).toHaveTextContent("Jordan Lee (Republican)");
  });

  it("shows Vacant for a confirmed vacancy", () => {
    renderSection([HOUSE]);

    const house = screen.getByRole("link", { name: HOUSE_LABEL }).closest("li");
    expect(house).toHaveTextContent("— Vacant");
  });

  it("renders nothing for an empty or missing list", () => {
    renderRoutes(
      [
        {
          path: "/",
          element: (
            <>
              <CurrentOfficialsSection officials={[]} backTo={BACK_TO} />
              <CurrentOfficialsSection officials={undefined} backTo={BACK_TO} />
            </>
          ),
        },
      ],
      "/"
    );

    expect(screen.queryByRole("heading", { name: "Current officials" })).not.toBeInTheDocument();
    expect(screen.queryByRole("list")).not.toBeInTheDocument();
  });

  it("links each office to its page and hands over the list for the rail", async () => {
    const user = userEvent.setup();
    const { router } = renderSection([SENATE, GOVERNOR, HOUSE]);

    expect(screen.getByRole("link", { name: "U.S. Senator" })).toHaveAttribute(
      "href",
      "/offices/o-sen/districts/d-nc"
    );
    expect(screen.getByRole("link", { name: HOUSE_LABEL })).toHaveAttribute(
      "href",
      "/offices/o-house/districts/d-cd4"
    );

    await user.click(screen.getByRole("link", { name: "Governor" }));
    expect(router.state.location.pathname).toBe("/offices/o-gov/districts/d-nc");
    expect(router.state.location.state).toEqual({
      backTo: BACK_TO,
      offices: [
        { office_id: "o-sen", district_id: "d-nc", label: "U.S. Senator" },
        { office_id: "o-gov", district_id: "d-nc", label: "Governor" },
        { office_id: "o-house", district_id: "d-cd4", label: HOUSE_LABEL },
      ],
    });
  });
});
