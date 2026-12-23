-- Jacksonville's mayor and five at-large council members are elected by all of
-- Duval County, not only by residents of the city.
--
-- The city and county governments are consolidated, but Jacksonville Beach,
-- Atlantic Beach, Neptune Beach and Baldwin kept their own town governments
-- and lie outside the Jacksonville city district. Their voters still choose
-- these six seats: in the May 2023 election, Mayor and At-Large Group 5 were
-- on the ballot in all 186 county precincts, the same as Property Appraiser
-- (https://enr.electionsfl.org/DUV/Summary/3385/).
--
-- The six March 2027 races and the officials now in those seats sat on the
-- city district, so people in the four towns could not see them. This moves
-- both to the county district. City addresses are in the county too, so they
-- keep them. The titles gain the city's name, since "Mayor" alone on a county
-- row could be read as a beach town's own mayor. The 14 council districts stay
-- on their own district rows.
--
-- A database without these rows is left alone, and running this again changes
-- nothing.

BEGIN;

CREATE TEMP TABLE jacksonville_moved_races ON COMMIT DROP AS
SELECT
  election.id,
  election.election_date,
  election.official_ballot_title,
  election.official_ballot_title_key,
  election.race_type,
  city.id AS city_id,
  county.id AS county_id,
  county.name AS county_name
FROM public.elections AS election
JOIN public.districts AS city
  ON city.id = election.district_id
 AND city.district_type = 'place'
 AND city.geoid_compact = '1235000'
JOIN public.districts AS county
  ON county.district_type = 'county'
 AND county.geoid_compact = '12031'
WHERE election.race_type = 'office'
  AND (
    election.official_ballot_title_key = 'mayor'
    OR election.official_ballot_title_key ~ '^city council member at large group [1-5]$'
  );

-- A research reminder keys on (election_id, district_id) and that key cannot be
-- deferred, so the reminders go out before the move and back in after it.
CREATE TEMP TABLE jacksonville_moved_deferrals ON COMMIT DROP AS
SELECT deferral.*
FROM public.manual_research_deferrals AS deferral
JOIN jacksonville_moved_races AS moved ON moved.id = deferral.election_id;

DELETE FROM public.manual_research_deferrals AS deferral
USING jacksonville_moved_races AS moved
WHERE deferral.election_id = moved.id;

UPDATE public.elections AS election
SET district_id = moved.county_id,
    official_ballot_title = 'Jacksonville ' || moved.official_ballot_title,
    official_ballot_title_key = 'jacksonville ' || moved.official_ballot_title_key,
    updated_at = now()
FROM jacksonville_moved_races AS moved
WHERE election.id = moved.id;

UPDATE jacksonville_moved_deferrals AS deferral
SET district_id = moved.county_id,
    district_name_snapshot = moved.county_name
FROM jacksonville_moved_races AS moved
WHERE deferral.election_id = moved.id;

INSERT INTO public.manual_research_deferrals
SELECT * FROM jacksonville_moved_deferrals;

-- Keeps later research from writing the same races on the city district again.
INSERT INTO public.retired_election_identities (
  district_id, election_date, official_ballot_title_key, official_ballot_title, race_type,
  election_id, action, reason, source_url, superseded_by_election_ids
)
SELECT
  moved.city_id,
  moved.election_date,
  moved.official_ballot_title_key,
  moved.official_ballot_title,
  moved.race_type,
  moved.id,
  'superseded',
  'Moved onto Duval County; all county voters elect this seat, including the four towns outside the city district',
  'https://enr.electionsfl.org/DUV/Summary/3385/',
  ARRAY[moved.id]
FROM jacksonville_moved_races AS moved
ON CONFLICT DO NOTHING;

UPDATE public.officeholder_terms AS term
SET district_id = county.id,
    seat_label = CASE office.canonical_name
      WHEN 'Mayor' THEN 'Mayor of Jacksonville'
      ELSE 'Jacksonville City Council, ' || term.seat_label
    END,
    updated_at = now()
FROM public.districts AS city,
     public.districts AS county,
     public.offices AS office
WHERE city.district_type = 'place'
  AND city.geoid_compact = '1235000'
  AND county.district_type = 'county'
  AND county.geoid_compact = '12031'
  AND term.district_id = city.id
  AND office.id = term.office_id
  AND office.scope = 'place'
  AND (
    office.canonical_name = 'Mayor'
    OR (office.canonical_name = 'City Council Member' AND term.seat_label LIKE 'At-Large Group %')
  );

COMMIT;
