-- Two offices Pennsylvania voters elect that the catalog lacked.
--
-- Tax Collector (place): a borough elects a collector of its own property
-- taxes and of the county's and school district's (Local Tax Collection Law,
-- 72 P.S. 5511.1 et seq.). The catalog only had county tax offices.
--
-- Jury Commissioner (county): two are elected in counties that kept the
-- office. With the president judge they form the jury selection commission
-- (42 Pa.C.S. 2122), which builds the yearly list of prospective jurors, draws
-- names from it at random, and decides who is qualified (4521, 4522).

BEGIN;

INSERT INTO public.offices (scope, canonical_name, summary)
VALUES
  (
    'place',
    'Tax Collector',
    'Collecting property taxes for the town, the county, and the schools
Sending tax bills and taking payments
Keeping records of what is paid and what is still owed'
  ),
  (
    'county',
    'Jury Commissioner',
    'Building the yearly list of people who can be called for jury duty
Overseeing the random drawing of names from that list
Deciding who is qualified to serve on a jury'
  )
ON CONFLICT (scope, canonical_name) DO NOTHING;

INSERT INTO public.office_title_aliases (office_id, scope, alias_text, normalized_alias)
SELECT o.id, o.scope, v.alias_text, v.normalized_alias
FROM (VALUES
        ('place', 'Tax Collector', 'Tax Collector', 'tax collector'),
        ('county', 'Jury Commissioner', 'Jury Commissioner', 'jury commissioner')
     ) AS v(scope, canonical_name, alias_text, normalized_alias)
JOIN public.offices AS o
  ON o.scope = v.scope
 AND o.canonical_name = v.canonical_name
ON CONFLICT (scope, normalized_alias) DO NOTHING;

INSERT INTO public.office_research_areas (office_id, research_area_id)
SELECT o.id, ra.id
FROM (VALUES
        ('place', 'Tax Collector', ARRAY['anti_corruption', 'government_efficiency', 'government_spending_reduction', 'housing_affordability']::text[]),
        ('county', 'Jury Commissioner', ARRAY['civil_rights', 'criminal_justice_and_civil_liberties', 'data_privacy', 'government_efficiency']::text[])
     ) AS v(scope, canonical_name, slugs)
JOIN public.offices AS o
  ON o.scope = v.scope
 AND o.canonical_name = v.canonical_name
JOIN public.research_areas AS ra
  ON ra.slug = ANY (v.slugs)
ON CONFLICT DO NOTHING;

COMMIT;
