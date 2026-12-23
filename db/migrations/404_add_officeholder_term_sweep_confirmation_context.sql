-- An officeholder with no election on file can now have a finished records
-- search. The records writer takes their verified, current or incoming
-- officeholder_terms row as the research context, so the confirmations table
-- has to accept that context type. context_id then holds the term's id.

BEGIN;

ALTER TABLE public.candidate_record_sweep_confirmations
    DROP CONSTRAINT chk_candidate_record_sweep_confirmations_context_type;

ALTER TABLE public.candidate_record_sweep_confirmations
    ADD CONSTRAINT chk_candidate_record_sweep_confirmations_context_type
    CHECK (context_type IN ('election', 'presidential_cycle', 'officeholder_term'));

COMMIT;
