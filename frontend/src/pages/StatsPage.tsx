import type { LoaderFunctionArgs, MetaFunction } from "react-router";
import { Link, useLoaderData } from "react-router";
import type { ReactNode } from "react";
import type { SiteStatsCounts, SiteStatsElectionDayCounts, SiteStatsResponse } from "@voteapp/api-client";
import { APP_NAME, formatElectionDate } from "@voteapp/api-client";
import { JsonLdScript } from "../components/JsonLdScript";
import { ORGANIZATION_ID } from "../components/SiteJsonLd";
import { RouteError } from "../components/RouteError";
import { StateBars, StatTiles } from "../components/StatsCharts";
import { loadFromApi } from "../lib/loadFromApi";
import { pageMeta, SITE_ORIGIN } from "../lib/pageMeta";

// Coverage numbers as a page: how many races, candidates, and measures the
// site holds, per state. The dated, sourced facts nobody else assembles
// (uncontested races per state, candidates by party at every level) are
// what journalists and answer engines quote — and the Dataset markup lets
// Google's dataset search list the JSON behind it.
export async function loader({ request }: LoaderFunctionArgs) {
  return loadFromApi<SiteStatsResponse>("/api/stats", request);
}

const n = (value: number) => value.toLocaleString("en-US");

function percent(part: number, whole: number): string {
  return whole === 0 ? "0%" : `${Math.round((part / whole) * 100)}%`;
}

/**
 * The whole picture in sentences, for the search description and the Dataset
 * markup. The page itself shows the same numbers as tiles, bars, and tables.
 */
export function statsAnswerText(data: SiteStatsResponse): string {
  const t = data.totals;
  const officeRaces = t.upcoming_contested + t.upcoming_uncontested;
  const next = t.next_election_date ? ` The next election day on file is ${formatElectionDate(t.next_election_date)}.` : "";
  return (
    `As of ${formatElectionDate(data.as_of)}, ${APP_NAME} covers ${n(t.upcoming_elections)} upcoming elections in ${n(t.districts)} districts across ${n(t.states)} states, ` +
    `including ${n(t.upcoming_measures)} ballot measures. ` +
    `Of the ${n(officeRaces)} office races with a known candidate list, ${n(t.upcoming_uncontested)} (${percent(t.upcoming_uncontested, officeRaces)}) are uncontested. ` +
    `${n(t.upcoming_candidates)} candidates are running: ${n(t.upcoming_democratic)} Democrats, ${n(t.upcoming_republican)} Republicans, and ${n(t.upcoming_other)} independents, minor-party, or nonpartisan candidates. ` +
    `The site holds ${n(t.candidate_records)} sourced candidate records.${next}${lastGeneralText(data)}`
  );
}

// Upcoming counts fall to near zero the day after a general election, so the
// paragraph also says what the site covered for the one just held.
function lastGeneralText(data: SiteStatsResponse): string {
  const general = data.last_general;
  if (!general) {
    return "";
  }
  const g = general.totals;
  return (
    ` For the general election on ${formatElectionDate(general.election_date)}, it covered ${n(g.elections)} elections in ${n(g.states)} states, ` +
    `including ${n(g.measures)} ballot measures and ${n(g.candidates)} candidates.`
  );
}

export const meta: MetaFunction<typeof loader> = ({ data }) => {
  if (!data) {
    return [{ title: `Something went wrong · ${APP_NAME}` }];
  }
  return pageMeta({
    title: `Election coverage statistics · ${APP_NAME}`,
    description: statsAnswerText(data),
    path: "/stats",
  });
};

export function ErrorBoundary() {
  return <RouteError />;
}

const UPCOMING_COLUMNS: { key: keyof SiteStatsCounts; label: string }[] = [
  { key: "upcoming_elections", label: "Upcoming elections" },
  { key: "upcoming_contested", label: "Contested" },
  { key: "upcoming_uncontested", label: "Uncontested" },
  { key: "upcoming_measures", label: "Ballot measures" },
  { key: "upcoming_candidates", label: "Candidates" },
  { key: "upcoming_democratic", label: "Dem." },
  { key: "upcoming_republican", label: "Rep." },
  { key: "upcoming_other", label: "Other" },
];

const ELECTION_DAY_COLUMNS: { key: keyof SiteStatsElectionDayCounts; label: string }[] = [
  { key: "elections", label: "Elections" },
  { key: "contested", label: "Contested" },
  { key: "uncontested", label: "Uncontested" },
  { key: "measures", label: "Ballot measures" },
  { key: "candidates", label: "Candidates" },
  { key: "democratic", label: "Dem." },
  { key: "republican", label: "Rep." },
  { key: "other", label: "Other" },
];

type TableRow = { state: string; name: string; counts: number[]; last?: ReactNode };

/** One row per state plus an "All states" total; `lastLabel` adds a trailing text column. */
function StateCountsTable(props: {
  heading: string;
  labels: string[];
  rows: TableRow[];
  totals: { counts: number[]; last?: ReactNode };
  lastLabel?: string;
}) {
  return (
    <section className="space-y-2">
      <h2 className="text-heading font-semibold">{props.heading}</h2>
      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead>
            <tr className="border-b border-line text-left text-xs uppercase tracking-wide text-ink-soft">
              <th scope="col" className="py-2 pr-3">State</th>
              {props.labels.map((label) => (
                <th key={label} scope="col" className="py-2 pr-3 text-right">
                  {label}
                </th>
              ))}
              {props.lastLabel ? <th scope="col" className="py-2">{props.lastLabel}</th> : null}
            </tr>
          </thead>
          <tbody className="divide-y divide-line">
            {props.rows.map((row) => (
              <tr key={row.state}>
                <th scope="row" className="py-2 pr-3 text-left font-normal">
                  <Link to={`/browse/${row.state.toLowerCase()}`} className="text-navy underline hover:text-ink">
                    {row.name}
                  </Link>
                </th>
                {row.counts.map((count, index) => (
                  <td key={props.labels[index]} className="py-2 pr-3 text-right tabular-nums">
                    {n(count)}
                  </td>
                ))}
                {props.lastLabel ? <td className="py-2 whitespace-nowrap text-ink-soft">{row.last}</td> : null}
              </tr>
            ))}
            <tr className="font-semibold">
              <th scope="row" className="py-2 pr-3 text-left">
                All states
              </th>
              {props.totals.counts.map((count, index) => (
                <td key={props.labels[index]} className="py-2 pr-3 text-right tabular-nums">
                  {n(count)}
                </td>
              ))}
              {props.lastLabel ? <td className="py-2 whitespace-nowrap">{props.totals.last}</td> : null}
            </tr>
          </tbody>
        </table>
      </div>
    </section>
  );
}

const dateOrDash = (date: string | null) => (date ? formatElectionDate(date) : "—");

// The charts draw one set of elections: the general election just held, or
// everything upcoming — whichever the page leads with.
type ChartView = {
  heading: string;
  states: number;
  counts: SiteStatsElectionDayCounts;
  byState: { state: string; name: string; value: number }[];
};

const TOP_STATES = 15;

function chartView(data: SiteStatsResponse, generalFirst: boolean): ChartView {
  const general = data.last_general;
  if (generalFirst && general) {
    return {
      heading: `The ${formatElectionDate(general.election_date)} general election in numbers`,
      states: general.totals.states,
      counts: general.totals,
      byState: general.states.map((state) => ({ state: state.state, name: state.name, value: state.elections })),
    };
  }
  const t = data.totals;
  return {
    heading: "Upcoming elections in numbers",
    states: data.states.filter((state) => state.upcoming_elections > 0).length,
    counts: {
      elections: t.upcoming_elections,
      contested: t.upcoming_contested,
      uncontested: t.upcoming_uncontested,
      measures: t.upcoming_measures,
      candidates: t.upcoming_candidates,
      democratic: t.upcoming_democratic,
      republican: t.upcoming_republican,
      other: t.upcoming_other,
    },
    byState: data.states.map((state) => ({ state: state.state, name: state.name, value: state.upcoming_elections })),
  };
}

// One short line under the title: when the numbers were computed and what
// is next on the calendar.
function updatedLine(data: SiteStatsResponse, generalFirst: boolean): string {
  const updated = `Updated ${formatElectionDate(data.as_of)}.`;
  const next = data.totals.next_election_date;
  if (!next) {
    return updated;
  }
  return generalFirst
    ? `${updated} ${n(data.totals.upcoming_elections)} elections are coming up; the next is ${formatElectionDate(next)}.`
    : `${updated} The next election day on file is ${formatElectionDate(next)}.`;
}

function StatsCharts({ view, candidateRecords }: { view: ChartView; candidateRecords: number }) {
  const c = view.counts;
  const topStates = view.byState
    .filter((state) => state.value > 0)
    .sort((a, b) => b.value - a.value)
    .slice(0, TOP_STATES);
  return (
    <section className="space-y-5">
      <h2 className="text-heading font-semibold">{view.heading}</h2>
      <StatTiles
        tiles={[
          { label: "Elections", value: c.elections },
          { label: "States", value: view.states },
          { label: "Ballot measures", value: c.measures },
          { label: "Candidates", value: c.candidates },
          { label: "Sourced records", value: candidateRecords },
        ]}
      />
      <div className="space-y-2">
        <h3 className="font-semibold text-ink">Which states have the most elections?</h3>
        <StateBars rows={topStates} />
      </div>
    </section>
  );
}

export function StatsPage() {
  const data = useLoaderData<typeof loader>();
  const answer = statsAnswerText(data);
  const general = data.last_general ?? null;
  const upcomingTable = (
    <StateCountsTable
      key="upcoming"
      heading="How many elections are coming up in each state?"
      labels={UPCOMING_COLUMNS.map((column) => column.label)}
      rows={data.states.map((state) => ({
        state: state.state,
        name: state.name,
        counts: UPCOMING_COLUMNS.map((column) => Number(state[column.key] ?? 0)),
        last: dateOrDash(state.next_election_date),
      }))}
      totals={{
        counts: UPCOMING_COLUMNS.map((column) => Number(data.totals[column.key] ?? 0)),
        last: dateOrDash(data.totals.next_election_date),
      }}
      lastLabel="Next election"
    />
  );
  const generalTable = general ? (
    <StateCountsTable
      key="general"
      heading={`How many elections were covered in each state on ${formatElectionDate(general.election_date)}?`}
      labels={ELECTION_DAY_COLUMNS.map((column) => column.label)}
      rows={general.states.map((state) => ({
        state: state.state,
        name: state.name,
        counts: ELECTION_DAY_COLUMNS.map((column) => state[column.key]),
      }))}
      totals={{ counts: ELECTION_DAY_COLUMNS.map((column) => general.totals[column.key]) }}
    />
  ) : null;
  // The fuller table leads: upcoming before a general election, the one
  // just held in the months after it.
  const generalFirst = general !== null && general.totals.elections > data.totals.upcoming_elections;
  return (
    <div className="mx-auto max-w-3xl space-y-6 px-4 py-8">
      <JsonLdScript
        data={{
          "@type": "Dataset",
          "@id": `${SITE_ORIGIN}/stats#dataset`,
          name: `${APP_NAME} election coverage statistics`,
          description: answer,
          url: `${SITE_ORIGIN}/stats`,
          dateModified: data.as_of,
          creator: { "@id": ORGANIZATION_ID },
          publisher: { "@id": ORGANIZATION_ID },
          license: "https://creativecommons.org/licenses/by/4.0/",
          isAccessibleForFree: true,
          spatialCoverage: { "@type": "Place", name: "United States", address: { "@type": "PostalAddress", addressCountry: "US" } },
          keywords: ["elections", "candidates", "ballot measures", "uncontested races", "United States", "2026"],
          distribution: [
            { "@type": "DataDownload", encodingFormat: "application/json", contentUrl: `${SITE_ORIGIN}/api/stats` },
          ],
        }}
      />
      <div>
        <h1 className="text-title font-bold">Election coverage statistics</h1>
        <p className="mt-2 text-body text-ink">
          How many elections, ballot measures, and candidates {APP_NAME} covers in each state.
        </p>
        <p className="mt-1 text-sm text-ink-soft">{updatedLine(data, generalFirst)}</p>
      </div>
      <StatsCharts view={chartView(data, generalFirst)} candidateRecords={data.totals.candidate_records} />
      {generalFirst ? [generalTable, upcomingTable] : [upcomingTable, generalTable]}
      <section className="space-y-2">
        <h2 className="text-heading font-semibold">About these numbers</h2>
        <ul className="list-disc space-y-1 pl-5 text-sm text-ink-soft">
          <li>Upcoming counts cover elections dated today or later.</li>
          <li>A race is uncontested when every candidate on the ballot wins a seat.</li>
          <li>Judicial retention questions count as elections, but as neither contested nor uncontested.</li>
          <li>
            Free to reuse with credit to {APP_NAME} and a link to this page. Also available as JSON at{" "}
            <code>/api/stats</code>.
          </li>
          <li>
            How the data is gathered:{" "}
            <Link to="/methodology" className="underline hover:text-ink">
              methodology
            </Link>
            .
          </li>
        </ul>
      </section>
    </div>
  );
}

export default StatsPage;
