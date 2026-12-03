import { afterEach, describe, expect, it, vi } from "vitest";
import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { SiteStatsResponse } from "@voteapp/api-client";
import { StatsPage, ErrorBoundary, meta, statsAnswerText } from "./StatsPage";
import { renderRoutes } from "../test/render";
import { apiError, stubApiRoutes } from "../test/mockApi";

const ANONYMOUS = { "/api/me": apiError(401, "unauthorized", "Not logged in") };

const STATS: SiteStatsResponse = {
  as_of: "2026-09-24",
  totals: {
    states: 2,
    districts: 14,
    upcoming_elections: 44,
    upcoming_contested: 28,
    upcoming_uncontested: 12,
    upcoming_measures: 4,
    upcoming_candidates: 70,
    upcoming_democratic: 30,
    upcoming_republican: 35,
    upcoming_other: 5,
    next_election_date: "2026-10-06",
    candidate_records: 12345,
  },
  states: [
    {
      state: "AK",
      name: "Alaska",
      districts: 2,
      upcoming_elections: 4,
      upcoming_contested: 3,
      upcoming_uncontested: 2,
      upcoming_measures: 1,
      upcoming_candidates: 0,
      upcoming_democratic: 0,
      upcoming_republican: 0,
      upcoming_other: 0,
      next_election_date: "2026-10-06",
    },
    {
      state: "KY",
      name: "Kentucky",
      districts: 12,
      upcoming_elections: 40,
      upcoming_contested: 25,
      upcoming_uncontested: 10,
      upcoming_measures: 3,
      upcoming_candidates: 70,
      upcoming_democratic: 30,
      upcoming_republican: 35,
      upcoming_other: 5,
      next_election_date: "2026-11-03",
    },
  ],
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("StatsPage", () => {
  it("opens with the whole picture in sentences and tabulates every state with a link", async () => {
    stubApiRoutes({ ...ANONYMOUS });
    renderRoutes(
      [
        { path: "/stats", element: <StatsPage />, errorElement: <ErrorBoundary />, hydrateFallbackElement: <p />, loader: () => STATS },
        { path: "/browse/:state", element: <p /> },
      ],
      "/stats"
    );

    expect(await screen.findByRole("heading", { name: "Election coverage statistics" })).toBeInTheDocument();
    // The full paragraph is for search engines; the page shows a short lead.
    expect(statsAnswerText(STATS)).toBe(
      "As of September 24, 2026, Elections Simplified covers 44 upcoming elections in 14 districts across 2 states, including 4 ballot measures. " +
        "Of the 40 office races with a known candidate list, 12 (30%) are uncontested. " +
        "70 candidates are running: 30 Democrats, 35 Republicans, and 5 independents, minor-party, or nonpartisan candidates. " +
        "The site holds 12,345 sourced candidate records. The next election day on file is October 6, 2026."
    );
    expect(screen.queryByText(/Of the 40 office races/)).not.toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "How many elections are coming up in each state?" })).toBeInTheDocument();
    expect(screen.getByText("Upcoming counts cover elections dated today or later.")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "About these numbers" })).toBeInTheDocument();
    expect(screen.getByText("You may reuse these numbers if you credit Elections Simplified and link to this page.")).toBeInTheDocument();
    expect(screen.queryByText(/Developers can get the same data/)).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Kentucky" })).toHaveAttribute("href", "/browse/ky");
    expect(screen.getByRole("row", { name: /All states/ })).toHaveTextContent("44");
    // An API without the last-general block charts and tabulates upcoming elections alone.
    expect(screen.getByRole("heading", { name: "Upcoming elections in numbers" })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: /were covered in each state/ })).not.toBeInTheDocument();

    const script = document.querySelector('script[type="application/ld+json"]');
    const dataset = JSON.parse(script!.textContent ?? "{}");
    expect(dataset).toMatchObject({
      "@type": "Dataset",
      dateModified: "2026-09-24",
      distribution: [{ "@type": "DataDownload", encodingFormat: "application/json", contentUrl: "https://electionssimplified.com/api/stats" }],
    });
  });

  it("shows the last general election, and leads with it once little is upcoming", async () => {
    const afterElection: SiteStatsResponse = {
      ...STATS,
      as_of: "2026-12-03",
      totals: { ...STATS.totals, upcoming_elections: 3 },
      last_general: {
        election_date: "2026-11-03",
        totals: { states: 2, elections: 31851, contested: 900, uncontested: 400, measures: 150, candidates: 2500, democratic: 1000, republican: 1100, other: 400 },
        states: [
          { state: "AK", name: "Alaska", elections: 851, contested: 100, uncontested: 50, measures: 10, candidates: 500, democratic: 200, republican: 250, other: 50 },
          { state: "KY", name: "Kentucky", elections: 31000, contested: 800, uncontested: 350, measures: 140, candidates: 2000, democratic: 800, republican: 850, other: 350 },
        ],
      },
    };
    stubApiRoutes({ ...ANONYMOUS });
    renderRoutes(
      [
        { path: "/stats", element: <StatsPage />, errorElement: <ErrorBoundary />, hydrateFallbackElement: <p />, loader: () => afterElection },
        { path: "/browse/:state", element: <p /> },
      ],
      "/stats"
    );

    await screen.findByRole("heading", { name: "Election coverage statistics" });
    expect(statsAnswerText(afterElection)).toContain(
      "For the general election on November 3, 2026, it covered 31,851 elections in 2 states, including 150 ballot measures and 2,500 candidates."
    );
    const sections = screen.getAllByRole("heading", { level: 2 }).map((heading) => heading.textContent);
    expect(sections).toEqual([
      "The November 3, 2026 general election in numbers",
      "How many elections were covered in each state on November 3, 2026?",
      "About these numbers",
    ]);
    // Only the fuller set is tabulated, and the note about upcoming counts goes with it.
    expect(screen.queryByText("Upcoming counts cover elections dated today or later.")).not.toBeInTheDocument();

    // Every column heading sorts its table: counts largest first, then
    // smallest first on a second click. "All states" stays at the bottom.
    const table = screen.getByRole("table");
    const stateOrder = () =>
      within(table)
        .getAllByRole("rowheader")
        .map((cell) => cell.textContent);
    expect(stateOrder()).toEqual(["Alaska", "Kentucky", "All states"]);
    const user = userEvent.setup();
    await user.click(within(table).getByRole("button", { name: "Elections" }));
    expect(stateOrder()).toEqual(["Kentucky", "Alaska", "All states"]);
    expect(within(table).getByRole("columnheader", { name: "Elections" })).toHaveAttribute("aria-sort", "descending");
    await user.click(within(table).getByRole("button", { name: "Elections" }));
    expect(stateOrder()).toEqual(["Alaska", "Kentucky", "All states"]);
    expect(within(table).getByRole("columnheader", { name: "Elections" })).toHaveAttribute("aria-sort", "ascending");
    await user.click(within(table).getByRole("button", { name: "State" }));
    await user.click(within(table).getByRole("button", { name: "State" }));
    expect(stateOrder()).toEqual(["Kentucky", "Alaska", "All states"]);
    expect(screen.getByRole("row", { name: /All states/ })).toHaveTextContent("31,851");
    expect(screen.getByRole("link", { name: "Kentucky" })).toHaveAttribute("href", "/browse/ky");
  });

  it("uses the answer paragraph as the search description", () => {
    const tags = meta({ data: STATS, params: {}, location: { pathname: "/stats" }, matches: [] } as never);
    expect(tags).toContainEqual({ name: "description", content: statsAnswerText(STATS) });
    expect(tags).toContainEqual({ tagName: "link", rel: "canonical", href: "https://electionssimplified.com/stats" });
  });
});
