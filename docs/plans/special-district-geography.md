# Special-district geography

Status: proposal for review. No district rows are created by this document.

## Problem

Some November 3, 2026 contests have no district to attach to, so they cannot
be written without showing them to the wrong voters. Examples from San
Francisco and Oakland:

| Body | Seats on the Nov 2026 ballot (examples) | Electorate |
| --- | --- | --- |
| BART Board of Directors | District 4, District 8 | 9 districts across 3 counties (Alameda, Contra Costa, San Francisco) |
| AC Transit Board | Wards 3, 4, 5, 7 | 7 wards (2023 Plan Jade), parts of 2 counties |
| EBMUD Board | Wards 3, 7 | 7 wards, parts of 2 counties |
| East Bay Regional Park District Board | Wards 3, 5 | 7 wards, 2 counties |
| Peralta Community College District | Trustee Area 5 | 7 trustee areas inside Alameda County |
| City College of San Francisco | 3 at-large seats + 1 partial term | All of San Francisco |
| State Board of Equalization | District 2 | 4 districts covering California |

Two facts drive the design:

1. The Census geocoder (our only address-to-district source today) returns
   states, counties, places, school districts, and legislative districts. It
   returns none of these bodies.
2. Attaching a ward seat to a larger district (the county, or the statewide
   row) shows it to every resident of that larger area. The
   sub-jurisdiction seat badge (`subDistrictSeat.ts`) softens this for county
   supervisor seats, but a statewide BOE seat or a three-county BART seat is
   too far off to badge.

## Proposal

### 1. District types

Add two kinds of rows, not one type per agency:

- **`local_special`** for any local special district or sub-area of one: a
  transit, utility, or park ward, or a community college trustee area. A
  new text column `districts.special_kind` records the kind (`transit`,
  `water_utility`, `park`, `community_college`, and more later). The same
  district type is already being explored for reviewed local boundaries
  (migrations 300–301 on a separate branch); this plan should land on the
  same type and table rather than a second one.
- **A state-body district type for BOE**, following the precedent of the
  New Hampshire Executive Council (`state_executive_council`): a statewide
  board elected from a few large districts. Either reuse a generic name such
  as `state_board_district` or add `state_board_of_equalization`. Four rows.

Key format for `geoid_compact`: `<STATE>:<AGENCY>:<SEAT>`, for example
`CA:BART:4`, `CA:EBMUD:W7`, `CA:PERALTA:TA5`, `CA:BOE:2`. These are our own
keys; no federal GEOID exists for these areas.

No body here needs an agency-wide row. AC Transit's two at-large seats end
with the November 2026 election (Ordinance 20, adopted December 13, 2023),
which completes its move from five wards plus at-large to seven wards. The
old five-ward map must not be used.

### 2. Offices

`offices.scope` gains the new district types. New catalog offices, each with
three plain summary bullets:

- `Transit District Director` (`local_special`)
- `Utility District Director` (`local_special`)
- `Park District Director` (`local_special`)
- `Community College Trustee` gets a `local_special` twin. The existing
  county-scope row stays for trustee seats that really are elected
  countywide.
- `State Board of Equalization Member` moves to the new BOE scope. It has no
  elections today, so no election rows need rewriting.

City College of San Francisco needs no new geography: the district is
coextensive with the city and county, so its seats attach to the existing
San Francisco County row through the county-scope Community College Trustee
office. This can be written today.

### 3. Geometry

Store each polygon with where it came from, as the reviewed-boundary table
on the separate branch does (`geometry`, `boundary_source_url`,
`boundary_source_sha256`, `boundary_vintage`, `review_status`). Only rows
marked `verified` take part in address lookup.

Sources, in order of preference (each to be confirmed during review):

1. The agency's own adopted redistricting map (shapefile or GeoJSON). BART,
   EBMUD, EBRPD, and Peralta redrew in 2021–2022; AC Transit adopted its
   seven-ward Plan Jade map in December 2023. Use that map, not the pre-2024
   five-ward map.
2. The county registrar's district layers, which assign every precinct to
   each district on the ballot.
3. For BOE, the 2021 California Citizens Redistricting Commission final
   maps.

Geometry is loaded by an import script from a reviewed file, never typed in
by hand. The script refuses a file whose SHA-256 differs from the one
recorded at review.

The database has no PostGIS, so point-in-polygon runs in the backend, like
the separate branch's `localSpecialDistrictEligibility.ts`. Polygon counts
are small (dozens per state), so this is cheap.

### 4. Address resolution

After the geocoder returns coordinates and its district keys:

1. Load verified polygons for the address's state (cached in memory).
2. Test the point against each polygon.
3. If the point lies within a set margin of an edge (25 m on the separate
   branch), do not guess. Return no key for that body and add a warning, so
   the ballot can say "we could not tell which ward you are in" instead of
   showing the wrong seat.
4. Add the matching keys to `district_keys` and `user_districts` like any
   other type.

Saved users are not refreshed automatically. The app stores district IDs
only, never the address or its coordinates, so the backend has nothing to
re-resolve when new geometry lands. A saved user sees the new seats after
re-entering an address; new users get them at once. This is the same
limitation the 120th-Congress House override accepted
(`usHouse2026Redistricting.ts`). No address re-entry flow is part of this
plan.

### 5. Research pipeline

Election discovery and roster research work per district row, so each new
row becomes a normal research target once it exists. The manual-research
skill needs a short section on special-district seat titles (for example
"Director, BART District 4" to `CA:BART:4`).

## Rollout order

1. Schema: district types, `special_kind`, office scopes, catalog offices.
2. BOE: four districts, one statewide source, largest audience.
3. Bay Area bodies above, one agency per PR, each with its source file and
   review note.
4. Other states' special districts, driven by user demand data.

## Council wards and trustee areas (2026-11-07)

A city council ward or a school board trustee area is the same problem one
level down: the seat's election sits on the whole-city or whole-school row,
so every resident sees every ward. `npm run manual:ward-boundaries:import`
(`backend/src/scripts/importWardBoundaries.ts`) loads one body's official
ward map as reviewed `local_special` rows keyed `<STATE>:<BODY>:<CC|SB>:<seat>`
and moves the ward seats' elections from the jurisdiction row onto their
ward rows. The office on each moved election is unchanged, so a council
ward still lists under City and a trustee area under School. The moved
identity goes into the retired ledger so a later discovery pass on the
city row cannot write the seat back.

Edge rule: a point within the margin of the line between two wards of one
body returns both wards (layer `reviewed_local_boundary_edge`) and the
seat badge shows for them; a point on a body's outer edge is still refused.

A payload is one JSON file per body: jurisdiction row, body key, seat name
template, official layer and seat field, every seat's source value,
eligibility page and vintage, and the reviewed layer hash. The first batch
covered 33 of the 40 largest bodies with numbered seats; Chicago's board
(no official layer), Duval County (board districts are pairs of council
districts; `source_values` supports that once the charter mapping is
recorded), Kern High School District, and Jefferson Parish schools (map
vintage unconfirmed) are still on their whole rows, as are the Florida and
Maryland boards that vote countywide.

A board that uses another body's wards only inside its own limits adds
`trim_to` (`kind`, `url`, `field`, `value`): the one official area every
ward is trimmed to. The ward and area lines are stored as published; the
land outside the area goes into `exclusion_geometry`, which the address
lookup already leaves out with the usual edge margin. The dry run prints
`landKeptPercent` for each seat. Example: Lexington, NC, whose school board
uses the city wards but only where they lie in the school district.

Some bodies number their countywide or citywide seats too (Hillsborough
County, FL elects commission districts 5 to 7 countywide). List those in
`jurisdiction_wide_seats`, with `office` set: their elections stay on the
jurisdiction row, and the dry run prints them as `jurisdictionWideTitles`.

A plain seat number also matches a Roman numeral in a ballot title, so seat
`3` takes "Ward III" and the payload keeps its numbers.

## Open questions

- One generic state-board type, or one type per body (BOE, NH Executive
  Council)?
- Should geometry files live in the repo (small, reviewable diffs) or in
  object storage with only the checksum in the repo?
- Population is unknown for most special districts. Vote-power scoring
  needs a rule for NULL population (skip the score, or use registered
  voters from the registrar).
