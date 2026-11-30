import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import { SavedBallotPage } from "./SavedBallotPage";
import { renderRoutes } from "../test/render";
import { stubApiRoutes } from "../test/mockApi";
import { ballotSummary, electionSummary, ME_VERIFIED } from "../test/fixtures";

const SIGNED_IN = {
  "/api/me": { body: ME_VERIFIED },
  "/api/me/ballot-preferences": { body: { sort: "vote_power", followed_first: false } },
};

const TWO_RACES = ballotSummary([electionSummary(), electionSummary({ id: "e-2", official_ballot_title: "Mayor" })]);

const OFFICIALS = [
  {
    office_id: "o-ag",
    office_name: "Attorney General",
    district_id: "d-nc",
    district_name: "North Carolina",
    district_type: "statewide",
    holders: [{ seat_label: "", candidate_id: "c-9", name: "Alex Rivera", party: "Democratic", vacancy: false }],
  },
];

function renderSavedBallot() {
  return renderRoutes(
    [
      { path: "/me/ballot", element: <SavedBallotPage /> },
      { path: "/elections/:electionId", element: <p /> },
    ],
    "/me/ballot"
  );
}

// The wide-screen shortcut on the saved ballot, as in BallotPage.test: jsdom
// has no matchMedia, so "wide" is a stub that matches every query, and the
// clock is frozen so the 2026-11-03 fixtures stay upcoming.
describe("SavedBallotPage wide-screen shortcut and current officials", () => {
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.setSystemTime(new Date("2026-08-01T12:00:00Z"));
    vi.stubGlobal("matchMedia", vi.fn().mockReturnValue({ matches: true }));
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("forwards a wide screen to the first race when the ballot has no officials", async () => {
    stubApiRoutes({ ...SIGNED_IN, "/api/me/ballot": { body: TWO_RACES } });
    const { router } = renderSavedBallot();

    await waitFor(() => expect(router.state.location.pathname).toBe("/elections/e-1"));
  });

  it("keeps the list when the ballot carries current officials, so they stay reachable", async () => {
    stubApiRoutes({ ...SIGNED_IN, "/api/me/ballot": { body: { ...TWO_RACES, officials: OFFICIALS } } });
    const { router } = renderSavedBallot();

    expect(await screen.findByRole("heading", { name: "Current officials" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Elections on November 3, 2026" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Attorney General" })).toHaveAttribute(
      "href",
      "/offices/o-ag/districts/d-nc"
    );
    expect(router.state.location.pathname).toBe("/me/ballot");
  });
});
