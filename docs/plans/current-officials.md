# Current officials by address (NC first)

Status: PLAN. Not started.

## Problem

The app shows only people on an upcoming or just-past ballot
(`BALLOT_PAST_ELECTION_VISIBILITY_DAYS = 3` in
`backend/src/pipeline/address/ballotLookup.ts`). After an election, an address
search shows nothing about who represents that address now. A user asked for:
"type an address, see who holds each office today, and what each of them has
done."

## What the user sees

- No new entry point. The ballot page that opens after an address search
  gets a "Current officials" section:
  - With no upcoming elections, it appears right under the existing "No
    upcoming elections found for these districts yet..." notice
    (`frontend/src/pages/BallotPage.tsx`).
  - With upcoming elections, it appears below the races.
- Guests and signed-in users get it for any NC address they search. Searching
  another address does not change a user's saved address.
- A plain list, one line per office, in ballot order (`ballotContestRank.ts`):
  the office name, then the official's name and party. Most offices have one
  official. Offices with more than one (U.S. Senate) list each person under
  the same office name.
- One plain line under the list: "Local offices are not included yet."
- Clicking an office opens one new page, the office page, the same way
  clicking a race opens `ElectionPage`. It shows the office's existing
  3-bullet description (`offices.summary`, rendered like `officeSummaryLines`
  in `ElectionPage.tsx`), then the current official(s). Each name links to the
  existing `CandidatePage`, which already shows the summary and track record
  (`candidate_records`).
- On wide screens, when the visitor came from the list, the office page uses
  the existing split view (`docs/plans/split-detail-layout.md`): the office
  list stays as the left rail and the selected office's details show on the
  right. Clicking another office in the rail swaps the details. A shared or
  reloaded office-page link has no list behind it, so it shows full-page.
  Narrow screens always use the full-page flow.
- A seat with a confirmed vacancy shows "Vacant". A seat with no current row
  is not shown.
- Reuse existing styles. No new colors, bands, or banners.

## Key facts (local DB, 2026-11-29)

- Address → districts already works (`addressResolverService.ts`,
  `addressDistrictLookup.ts`). Races and candidates are linked through
  `elections` → `candidate_elections`. Winners live in `election_results.winners`.
- NC 2026-11-03: 989 races locally, 120 with a stored winner. 214 candidates
  are flagged `is_incumbent`. `candidates.current_office` is free text, filled
  for 379 of 1,567 NC candidates. None of these sources proves who holds a
  seat today, because a winner may resign or an appointee may fill a seat. They
  are research leads only.
- Many seats were not on the 2026 ballot: U.S. Senator Budd (2028), the
  Governor and the rest of the Council of State (2024), staggered county and
  school boards, offices in most cities (most NC cities voted in 2025; some,
  such as Raleigh, voted in 2026), and many judges.
- NC General Assembly terms start Jan 1, 2027. U.S. House and the U.S. Senate
  seat on the 2026 ballot turn over Jan 3, 2027.
- Redistricting: NC voted on new U.S. House lines in 2026.
  `usHouse2026Redistricting.ts` already resolves addresses to the new (120th
  Congress) districts, and migration
  `284_relabel_redrawn_us_house_districts_120th.sql` relabeled the district
  rows. From Jan 3, 2027 those districts are also the serving districts.

## Design

### 1. Data: `officeholder_terms` table (one migration)

One row per person per seat per term:

- `candidate_id` → `candidates` (link to the existing profile; never create a
  duplicate)
- `office_id`, `district_id`, `seat_label` (all NOT NULL; `seat_label`
  defaults to `''` and tells apart the two U.S. Senate seats)
- `term_start`, `term_end` (`timestamptz`, both required: every first-release
  office has a fixed term, so a row nobody updates expires instead of showing
  a former official)
- `is_vacancy`, with a CHECK that it is true exactly when `candidate_id` is
  NULL
- `source_url`, `verified_at`

A row is current when `term_start <= now() < term_end`. The database stops
two people from holding the same seat at overlapping times, treating each term
as starting at `term_start` and ending just before `term_end`, so back-to-back
terms do not overlap. When the writer adds a successor, it sets the outgoing
holder's `term_end` to the successor's `term_start` in the same transaction.
Because a winner's row starts on their swearing-in date, the page switches from
the outgoing holder to the newcomer on that day with no extra job.

### 2. Filling the table: manual research only

- Add one "officeholder roster" stage to `voteapp-manual-research`, with a
  payload contract and validator in `src/contracts` and a writer that can be
  run more than once without creating duplicates. Follow the existing roster
  stage.
- Seats not on the 2026 ballot (Budd, the Council of State): research the
  current holder from the official roster.
- Seats on the 2026 ballot (U.S. House, the 2026 U.S. Senate seat, the General
  Assembly): research the incoming holder from certified results and load the
  new term starting on its swearing-in date. Official rosters do not list
  members-elect.
- Match every person to an existing candidate. Use 2026 winners, incumbent
  flags, and `current_office` only as hints. People without a profile go
  through the normal profile and records stages.
- No automatic step turns election results into officeholders.

### 3. API

- The existing ballot lookup response gains an `officials` list for the
  address's districts: office, district, seat label, and each holder's
  candidate ID, name and party (or vacancy). It uses the same districts the
  ballot already resolves, so there is no second address lookup and no change
  to rate limits or the address cache.
- A ZIP or city search returns only offices that the place settles (U.S.
  Senate, statewide offices). District seats need a street address.
- New `GET /api/offices/:officeId/districts/:districtId/officials` serves the
  office page: office name and summary, plus the current official(s). It takes
  only IDs, so the page URL is shareable and holds no address.

### 4. Frontend

- `BallotPage` renders the "Current officials" section from the ballot
  response's `officials` list: under the empty-ballot notice, or below the
  races when there are any. Each office links to the office page. If the list
  is empty, the section is hidden.
- New office page at `/offices/:officeId/districts/:districtId`. It reuses the
  office-description bullets from `ElectionPage` and the existing `DetailRail`
  split view. The office list for the rail comes from navigation state; with
  no state it renders full-page. Names link to `CandidatePage`.

## First release scope

U.S. Senate (both seats), U.S. House, the Council of State, and the NC General
Assembly. All of these come from statewide official rosters or certified
results and need no new local boundary work.

Release after Jan 3, 2027, when all first-release seats are on their new terms
and the new U.S. House map is the serving map. This removes any need for an
old-map/new-map switch or for researching outgoing members.

## Out of scope (for now)

- County, school board, city, and judicial seats (they need ward and seat
  boundary checks).
- Other states. The table and stage are state-neutral.
- Mobile app, photos and record counts in the list, and past officeholders.
- New kinds of records. The track record is whatever `candidate_records`
  already has.

## PR steps

1. Migration, roster payload contract, validator and writer, with tests.
   Research and import the first-release seats, including incoming terms and
   any verified vacancies.
2. `officials` list in the ballot lookup response, plus the office-page `GET`
   endpoint. Tests: a street address returns both senators, its House member
   and its two legislators; a ZIP-only search returns only statewide offices;
   an expired term is not returned; the ballot races are unchanged.
3. "Current officials" section on `BallotPage` and the office page. Tests: the
   section shows under the empty-ballot notice when no elections are upcoming
   and below the races when some are; clicking an office opens its page with
   the description and official(s); on wide screens the office list shows as
   the rail and clicking another office swaps the details; a reloaded office
   link renders full-page; searching another address leaves the saved address
   alone; a holder with no `candidate_elections` row (e.g. Budd) still opens
   on `CandidatePage`.

## Open questions

- First release: statewide only (recommended above), statewide plus a
  Pamlico County pilot, or all levels at once?
- Who rechecks the roster after the January handovers and any mid-term
  vacancy or appointment, and how often? This must be decided before PR 1
  merges.
