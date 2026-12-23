-- Two county offices the catalog lacked, and three Harris County races that
-- had the wrong office or none.
--
-- County Attorney (Civil Cases): in most states a county attorney is the
-- county's prosecutor, and the alias "County Attorney" -> District Attorney is
-- right. Harris County, Texas elects both: its county attorney handles the
-- county's civil matters (Tex. Gov't Code 45.201) and its district attorney
-- the criminal ones (43.180). The title alone cannot tell the two kinds apart,
-- so there is no alias; officeMatcher.ts routes Harris County by name.
--
-- Election Commissioner: Philadelphia's three City Commissioners run the
-- city's elections and voter registration. The place alias "City Commissioner"
-- -> City Council Member stays right for cities; the aliases here are for the
-- county scope only.
--
-- The two Harris County Department of Education trustee races had no office.
-- Their board oversees shared services for school districts and sets a small
-- property tax, which is what Educational Service Unit Board Member describes.

BEGIN;

INSERT INTO public.offices (scope, canonical_name, summary)
VALUES
  (
    'county',
    'County Attorney (Civil Cases)',
    'Advising county officials on what they can legally do
Handling lawsuits involving the county
Reviewing county contracts'
  ),
  (
    'county',
    'Election Commissioner',
    'Running elections, including polling places and mail ballots
Registering voters and keeping voter records
Counting the votes and certifying the results'
  )
ON CONFLICT (scope, canonical_name) DO NOTHING;

INSERT INTO public.office_title_aliases (office_id, scope, alias_text, normalized_alias)
SELECT o.id, 'county', v.alias_text, v.normalized_alias
FROM (VALUES
        ('Election Commissioner', 'Election Commissioner', 'election commissioner'),
        ('Election Commissioner', 'City Commissioner', 'city commissioner')
     ) AS v(canonical_name, alias_text, normalized_alias)
JOIN public.offices AS o
  ON o.scope = 'county'
 AND o.canonical_name = v.canonical_name
ON CONFLICT (scope, normalized_alias) DO NOTHING;

INSERT INTO public.office_research_areas (office_id, research_area_id)
SELECT o.id, ra.id
FROM (VALUES
        ('County Attorney (Civil Cases)', ARRAY['civil_rights', 'corporate_accountability', 'environment_and_public_health', 'government_efficiency']::text[]),
        ('Election Commissioner', ARRAY['anti_corruption', 'data_privacy', 'election_integrity', 'government_efficiency']::text[])
     ) AS v(canonical_name, slugs)
JOIN public.offices AS o
  ON o.scope = 'county'
 AND o.canonical_name = v.canonical_name
JOIN public.research_areas AS ra
  ON ra.slug = ANY (v.slugs)
ON CONFLICT DO NOTHING;

UPDATE public.elections AS election
SET office_id = office.id,
    updated_at = now()
FROM public.offices AS office,
     public.districts AS district
WHERE district.id = election.district_id
  AND district.state = 'TX'
  AND district.district_type = 'county'
  AND district.name = 'Harris County, Texas'
  AND election.race_type = 'office'
  AND election.official_ballot_title_key = 'county attorney unexpired term'
  AND office.scope = 'county'
  AND office.canonical_name = 'County Attorney (Civil Cases)';

UPDATE public.elections AS election
SET office_id = office.id,
    updated_at = now()
FROM public.offices AS office,
     public.districts AS district
WHERE election.office_id IS NULL
  AND district.id = election.district_id
  AND district.state = 'TX'
  AND district.district_type = 'county'
  AND district.name = 'Harris County, Texas'
  AND election.race_type = 'office'
  AND election.official_ballot_title_key LIKE 'harris county department of education county school trustee %'
  AND office.scope = 'local_special'
  AND office.canonical_name = 'Educational Service Unit Board Member';

COMMIT;
