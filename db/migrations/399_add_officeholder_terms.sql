BEGIN;

-- Who holds each seat, and for which term. A row is current when
-- term_start <= now() < term_end. Rows come only from the manual officeholder
-- roster stage (manual:officeholder-roster:write); nothing turns election
-- results into officeholders.

-- btree_gist lets the exclusion constraint below compare the uuid and text
-- columns with = next to the range overlap. First use in this repo.
CREATE EXTENSION IF NOT EXISTS btree_gist;

CREATE TABLE public.officeholder_terms (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  candidate_id uuid REFERENCES public.candidates(id),
  office_id uuid NOT NULL REFERENCES public.offices(id),
  district_id uuid NOT NULL REFERENCES public.districts(id),
  seat_label text NOT NULL DEFAULT '',
  term_start timestamptz NOT NULL,
  term_end timestamptz NOT NULL,
  is_vacancy boolean NOT NULL DEFAULT false,
  source_url text NOT NULL,
  verified_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT officeholder_terms_term_order_ck CHECK (term_end > term_start),
  CONSTRAINT officeholder_terms_vacancy_ck CHECK (is_vacancy = (candidate_id IS NULL)),
  -- One holder per seat at a time. A term covers term_start up to, but not
  -- including, term_end, so back-to-back terms do not overlap.
  CONSTRAINT officeholder_terms_seat_no_overlap_excl EXCLUDE USING gist (
    office_id WITH =,
    district_id WITH =,
    seat_label WITH =,
    (tstzrange(term_start, term_end, '[)')) WITH &&
  )
);
-- Current terms for an address's districts: district_id = ANY(...) AND term_end > now().
CREATE INDEX officeholder_terms_district_term_end_idx ON public.officeholder_terms(district_id, term_end);

COMMIT;
