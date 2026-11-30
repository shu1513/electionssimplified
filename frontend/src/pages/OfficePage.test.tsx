import { afterEach, describe, expect, it, vi } from "vitest";
import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { OfficePage } from "./OfficePage";
import { renderRoutes } from "../test/render";
import { apiError, stubApiRoutes } from "../test/mockApi";

const SENATE_API = "/api/offices/o-sen/districts/d-nc/officials";
const GOVERNOR_API = "/api/offices/o-gov/districts/d-nc/officials";

const SENATE = {
  office_id: "o-sen",
  office_name: "U.S. Senator",
  // A blank line between bullets: dropped, as on the election page.
  office_summary: "Votes on federal laws.\n\nConfirms federal judges.\n",
  district_id: "d-nc",
  district_name: "North Carolina",
  holders: [
    { seat_label: "Class 2", candidate_id: "c-1", name: "Alex Rivera", party: "Republican", vacancy: false },
    { seat_label: "Class 3", candidate_id: null, name: null, party: null, vacancy: true },
  ],
};
const GOVERNOR = {
  office_id: "o-gov",
  office_name: "Governor",
  office_summary: "Leads the state's executive branch.",
  district_id: "d-nc",
  district_name: "North Carolina",
  holders: [{ seat_label: "", candidate_id: "c-3", name: "Sam Patel", party: "Democratic", vacancy: false }],
};

// What CurrentOfficialsSection hands over on a click.
const NAV_STATE = {
  backTo: { path: "/ballot?d=d-1", label: "All elections" },
  offices: [
    { office_id: "o-sen", district_id: "d-nc", label: "U.S. Senator" },
    { office_id: "o-gov", district_id: "d-nc", label: "Governor" },
  ],
};

function renderOffice(entry: string | { pathname: string; state?: unknown }) {
  return renderRoutes(
    [
      { path: "/offices/:officeId/districts/:districtId", element: <OfficePage /> },
      { path: "/candidates/:candidateId", element: <p /> },
      { path: "/ballot", element: <p /> },
    ],
    entry
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("OfficePage", () => {
  it("renders the office description and its current officials", async () => {
    stubApiRoutes({ [SENATE_API]: { body: SENATE } });
    renderOffice("/offices/o-sen/districts/d-nc");

    expect(await screen.findByRole("heading", { level: 1, name: "U.S. Senator" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "What does this office do?" })).toBeInTheDocument();
    expect(screen.getByText("Votes on federal laws.")).toBeInTheDocument();
    expect(screen.getByText("Confirms federal judges.")).toBeInTheDocument();
    // Each name opens the existing candidate page; a vacant seat says so.
    expect(screen.getByRole("link", { name: "Alex Rivera" })).toHaveAttribute("href", "/candidates/c-1");
    expect(screen.getByText("Republican")).toBeInTheDocument();
    expect(screen.getByText("Vacant")).toBeInTheDocument();
  });

  it("shows not-found on a 404", async () => {
    stubApiRoutes({ [SENATE_API]: apiError(404, "not_found", "No such office") });
    renderOffice("/offices/o-sen/districts/d-nc");

    expect(await screen.findByText("Office not found.")).toBeInTheDocument();
    expect(screen.queryByRole("heading", { level: 1 })).not.toBeInTheDocument();
  });

  it("shows the office list as the rail when navigation state carries it, and swaps details on a click", async () => {
    stubApiRoutes({ [SENATE_API]: { body: SENATE }, [GOVERNOR_API]: { body: GOVERNOR } });
    const user = userEvent.setup();
    const { router } = renderOffice({ pathname: "/offices/o-sen/districts/d-nc", state: NAV_STATE });

    const rail = await screen.findByRole("navigation", { name: "Current officials" });
    // Wide screens only, by CSS as on the election page (jsdom applies
    // none): the rail's panel is display: none below the rail breakpoint.
    expect(rail.parentElement).toHaveClass("hidden", "rail:block");
    // The current office is highlighted, not a link.
    expect(within(rail).getByText("U.S. Senator").closest("li")).toHaveAttribute("aria-current", "page");
    expect(within(rail).getByRole("link", { name: "Back to All elections" })).toHaveAttribute(
      "href",
      "/ballot?d=d-1"
    );

    await user.click(within(rail).getByRole("link", { name: "Governor" }));

    expect(await screen.findByRole("heading", { level: 1, name: "Governor" })).toBeInTheDocument();
    expect(router.state.location.pathname).toBe("/offices/o-gov/districts/d-nc");
    expect(screen.getByRole("link", { name: "Sam Patel" })).toHaveAttribute("href", "/candidates/c-3");
    // The rail came along, now on the other office.
    const railAfter = screen.getByRole("navigation", { name: "Current officials" });
    expect(within(railAfter).getByText("Governor").closest("li")).toHaveAttribute("aria-current", "page");
    expect(within(railAfter).getByRole("link", { name: "U.S. Senator" })).toBeInTheDocument();
  });

  it("renders full-page with no rail on a shared or reloaded link", async () => {
    stubApiRoutes({ [SENATE_API]: { body: SENATE } });
    renderOffice("/offices/o-sen/districts/d-nc");

    expect(await screen.findByRole("heading", { level: 1, name: "U.S. Senator" })).toBeInTheDocument();
    expect(screen.queryByRole("navigation", { name: "Current officials" })).not.toBeInTheDocument();
  });
});
