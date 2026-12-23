-- Elected bodies in Seattle, Detroit and Portland that the catalog lacked.
--
-- Port Commissioner (county): all King County voters elect the Port of
-- Seattle's five commissioners. The port runs the seaport and Sea-Tac Airport
-- and may levy a property tax (RCW 53.12, 53.36).
--
-- Police Commissioner (local_special): Detroit elects seven of its eleven
-- police commissioners, one per council district (2012 Charter, 7-802, 7-803).
--
-- Metro Councilor, Metro Council President, Metro Auditor (local_special):
-- Metro is the elected regional government of the Portland, Oregon area. Six
-- councilors are elected by district; the president and the auditor by the
-- whole region. They get no aliases, because Louisville also calls its city
-- council "Metro Council"; officeMatcher.ts routes Oregon titles by name.

BEGIN;

INSERT INTO public.offices (scope, canonical_name, summary)
VALUES
  (
    'county',
    'Port Commissioner',
    'Setting policy for the public port, which can include a seaport and an airport
Approving the port''s budget and property tax
Hiring and overseeing the port''s executive director'
  ),
  (
    'local_special',
    'Police Commissioner',
    'Setting policies and rules for the police department
Overseeing how complaints about police are investigated
Making final decisions on police discipline'
  ),
  (
    'local_special',
    'Metro Councilor',
    'Deciding where the Portland area can grow
Setting policy for the region''s garbage and recycling, parks, and zoo
Approving the regional government''s budget'
  ),
  (
    'local_special',
    'Metro Council President',
    'Running Metro Council meetings and setting the council''s agenda
Appointing members of regional committees and boards
Choosing the regional government''s top manager, with the council''s approval'
  ),
  (
    'local_special',
    'Metro Auditor',
    'Checking how well the regional government''s programs work
Overseeing the yearly review of the regional government''s finances
Reporting to the public on problems found'
  )
ON CONFLICT (scope, canonical_name) DO NOTHING;

INSERT INTO public.office_title_aliases (office_id, scope, alias_text, normalized_alias)
SELECT o.id, o.scope, v.alias_text, v.normalized_alias
FROM (VALUES
        ('county', 'Port Commissioner', 'Port Commissioner', 'port commissioner'),
        ('county', 'Port Commissioner', 'Port of Seattle Commissioner', 'port of seattle commissioner'),
        ('local_special', 'Police Commissioner', 'Police Commissioner', 'police commissioner')
     ) AS v(scope, canonical_name, alias_text, normalized_alias)
JOIN public.offices AS o
  ON o.scope = v.scope
 AND o.canonical_name = v.canonical_name
ON CONFLICT (scope, normalized_alias) DO NOTHING;

INSERT INTO public.office_research_areas (office_id, research_area_id)
SELECT o.id, ra.id
FROM (VALUES
        ('county', 'Port Commissioner', ARRAY['environment_and_public_health', 'government_efficiency', 'government_spending_reduction', 'public_infrastructure']::text[]),
        ('local_special', 'Police Commissioner', ARRAY['civil_rights', 'criminal_justice_and_civil_liberties', 'government_efficiency', 'public_safety_and_crime_control']::text[]),
        ('local_special', 'Metro Councilor', ARRAY['environment_and_public_health', 'government_efficiency', 'government_spending_reduction', 'housing_affordability', 'public_infrastructure', 'social_programs_and_welfare']::text[]),
        ('local_special', 'Metro Council President', ARRAY['environment_and_public_health', 'government_efficiency', 'government_spending_reduction', 'housing_affordability', 'public_infrastructure', 'social_programs_and_welfare']::text[]),
        ('local_special', 'Metro Auditor', ARRAY['anti_corruption', 'corporate_accountability', 'government_efficiency', 'government_spending_reduction']::text[])
     ) AS v(scope, canonical_name, slugs)
JOIN public.offices AS o
  ON o.scope = v.scope
 AND o.canonical_name = v.canonical_name
JOIN public.research_areas AS ra
  ON ra.slug = ANY (v.slugs)
ON CONFLICT DO NOTHING;

COMMIT;
