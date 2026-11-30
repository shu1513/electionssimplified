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

- No new button or page. The ballot page that opens after an address search
  gets a "Current officials" section:
  - With no upcoming elections, it appears right under the existing "No
    upcoming elections found for these districts yet..." notice
    (`frontend/src/pages/BallotPage.tsx`).
  - With upcoming elections, it appears below the races.
- Guests and signed-in users get it for any NC address they search. Searching
  another address does not change a user's saved address.
- A plain list, one line per office, in ballot order (`ballotContestRank.ts`):
  the office name, then the official's name and party. Most offices have one
  official. Offices with more than one (U.S. Senate, at-large boards) list
  each person under the same office name.
- Clicking an office opens an office page, the same way clicking a race opens
  `ElectionPage`. It shows the office's existing 3-bullet description
  (`offices.summary`, rendered like `officeSummaryLines` in `ElectionPage.tsx`),
  then the current official(s). Each name links to the existing
  `CandidatePage`, which already shows the summary and track record
  (`candidate_records`).
- On wide screens the office page uses the existing split view
  (`docs/plans/split-detail-layout.md`): the office list stays as the left rail
  and the selected office's details show on the right. Clicking another office
  in the rail swaps the details. Narrow screens use the normal full-page flow.
- Sources and check dates are stored but not shown.
- A seat with a confirmed vacancy shows "Vacant". A seat we have not
  researched is not shown.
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
- Redistricting: NC voted on new U.S. House lines in 2026.
  `usHouse2026Redistricting.ts` swaps the Census geocoder's 119th-Congress
  district for the 120th (ballot) district. Migration
  `284_relabel_redrawn_us_house_districts_120th.sql` relabeled the shared
  district rows. Current House members still represent the 119th districts
  until noon Eastern on January 3, 2027. Example: an address that voted in
  CD1 may still be represented by CD3's member today.

## Design

### 1. Data: `officeholder_terms` table (one migration)

One row per person per seat per term:

- `candidate_id` → `candidates` (link to the existing profile; never create a
  duplicate)
- `office_id`, `district_id`, `seat_label` (this tells apart two U.S. senators
  or several at-large members)
- `term_start`, `term_end` (`timestamptz`; `term_end` NULL when unknown or
  open-ended)
- `is_vacancy` (a verified vacant seat, with `candidate_id` NULL)
- `source_url`, `verified_at`

A row is current when `term_start <= now()` and either `term_end` is NULL or
`term_end > now()`. The database stops two people from holding the same seat
at overlapping times, treating each term as starting at `term_start` and
ending just before `term_end`, so back-to-back terms do not overlap. When the
writer adds a successor, it sets the outgoing holder's `term_end` to the
successor's `term_start` in the same transaction. Because a winner's row
starts on their swearing-in date, the page switches from the outgoing holder
to the newcomer on that day with no extra job.

### 2. Filling the table: manual research only

- Add one "officeholder roster" stage to `voteapp-manual-research`, with a
  payload contract and validator in `src/contracts` and a writer that can be
  run more than once without creating duplicates. Follow the existing roster
  stage.
- Researchers work from official rosters: Congress, the NC Council of State,
  and the NC General Assembly. They use 2026 winners, incumbent flags, and
  `current_office` only as hints, and match every person to an existing
  candidate. People without a profile go through the normal profile and
  records stages.
- No automatic step turns election results into officeholders. A complete
  results sweep is not required first.

### 3. API: `POST /api/officials/lookup`

- Takes the same address input as the ballot lookup, so street addresses
  never appear in URLs. Uses the same rate limits.
- Resolves districts with the existing resolver, but picks the U.S. House map
  for the Congress that is serving now: the 119th until noon Eastern on Jan 3,
  2027, then the 120th. The choice applies to both the typed-text and
  coordinate lookup paths. The address cache and the district label shown
  must use the same map.
- Always resolves from the address text, never from saved district IDs. A
  saved ballot's district IDs cannot show which old House district the
  address was in.
- A ZIP or city search shows only the offices it determines (U.S. Senate,
  statewide offices). For district seats, it asks for a street address.
- Returns the current terms joined with each candidate's name, party, and
  photo, plus the check time.

`GET /api/offices/:officeId/districts/:districtId/officials` serves the office
page: the office name and summary, plus the current official(s) for that
seat. It takes only IDs, so the page URL is shareable and holds no address.

### 4. Frontend

- `BallotPage` calls `POST /api/officials/lookup` with the same address it
  used for the ballot. It renders the "Current officials" section under the
  empty-ballot notice, or below the races when there are any. Each office
  links to the office page.
- New office page at `/offices/:officeId/districts/:districtId`. It reuses
  the office-description bullets from `ElectionPage` and the existing
  `DetailRail` split view, with the office list as the rail. Names link to
  `CandidatePage`.
- If the lookup fails or returns no seats, the section is hidden and the
  ballot page works as it does today.

## First release scope

Recommended: U.S. Senate (both seats), U.S. House, the Council of State, and
the NC General Assembly. All of these come from statewide official rosters and
need no new local boundary work.

## Out of scope (for now)

- County, school board, city, and judicial seats (they need ward and seat
  boundary checks).
- Other states. The table and stage are state-neutral.
- Showing the next House member under the new map before Jan 3, 2027.
- Mobile app, record counts in the list, and past officeholders.
- New kinds of records. The track record is whatever `candidate_records`
  already has.

## PR steps

1. Migration, roster payload contract, validator and writer, with tests.
   Research and import the first-release seats, including any verified
   vacancies.
2. `POST /api/officials/lookup` with the serving-map choice and cache change,
   plus the office-page `GET` endpoint.
   Tests: one address that moved CD3 → CD1, checked just before and at noon
   Eastern on Jan 3, 2027; one unchanged address; a ZIP-only search. The
   ballot lookup must keep working as before.
3. "Current officials" section on `BallotPage` and the office page. Tests:
   the section shows under the empty-ballot notice when no elections are
   upcoming and below the races when some are; both senators show; an
   off-cycle holder shows; clicking an office opens its page with the
   description and official(s); on wide screens the office list shows as the
   rail and clicking another office swaps the details; searching another
   address leaves the saved address alone; a failed lookup hides the section;
   a profile with no researched records still renders.

## Open questions

- First release: statewide only (recommended above), statewide plus a
  Pamlico County pilot, or all levels at once?
- Before Jan 3, 2027: show only the sitting House member (old map), or also
  the next member from the new map?
- Who rechecks the roster after the January handovers and any mid-term
  vacancy or appointment?
