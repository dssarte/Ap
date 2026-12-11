-- FCG HelpDesk: clear QA's test data at "QA Test Store"
--
-- QA tests CAPAR (and anything else) on a store named "QA Test Store", with
-- its own store login and a test AM. Run this in the Supabase SQL editor
-- whenever QA is done, so test audits stop counting on the dashboards.
--
-- DELETES
--   Every audit at QA Test Store (drafts too), their CAPARs and the CAPARs'
--   notifications, and every ticket for the store or opened by those audits
--   (with their comments, feedback, status history and notifications).
--
-- KEEPS
--   The store, its test logins and everything at other stores.
--
-- It stops without deleting anything unless exactly one store is named
-- "QA Test Store". This can't be undone. Running it again is safe.

BEGIN;

CREATE TEMP TABLE qa_test_store_cleared (step integer, removed text, how_many integer);

DO $clear$
DECLARE
  store_count integer;
  test_store public.stores%ROWTYPE;
  label text;
  audit_ids text[];
  ticket_ids text[];
  n integer;
BEGIN
  SELECT count(*) INTO store_count
  FROM public.stores
  WHERE lower(btrim(store_name)) = 'qa test store';

  IF store_count <> 1 THEN
    RAISE EXCEPTION 'Stopped, nothing deleted: expected 1 store named QA Test Store, found %.', store_count;
  END IF;

  SELECT * INTO test_store
  FROM public.stores
  WHERE lower(btrim(store_name)) = 'qa test store';

  -- Audits name their store as "Brand - Store" or "Brand - Store, Location".
  label := lower(btrim(coalesce(test_store.brand_name, '')) || ' - ' || btrim(test_store.store_name));

  SELECT coalesce(array_agg(DISTINCT found.id), '{}') INTO audit_ids
  FROM (
    SELECT s.id
    FROM public.audit_submissions AS s
    WHERE lower(btrim(coalesce(s.brand, ''))) = label
       OR starts_with(lower(btrim(coalesce(s.brand, ''))), label || ',')
    UNION
    SELECT c.submission_id
    FROM public.capar_reports AS c
    WHERE c.store_id = test_store.id
  ) AS found;

  SELECT coalesce(array_agg(t.id), '{}') INTO ticket_ids
  FROM public.tickets AS t
  WHERE t.audit_submission_id = ANY (audit_ids)
     OR lower(btrim(coalesce(t.store_name, ''))) = 'qa test store';

  DELETE FROM public.notifications
  WHERE link IN (
    SELECT '/Capar?id=' || c.id FROM public.capar_reports AS c WHERE c.submission_id = ANY (audit_ids)
  );
  GET DIAGNOSTICS n = ROW_COUNT;
  INSERT INTO qa_test_store_cleared VALUES (3, 'CAPAR notifications', n);

  DELETE FROM public.notifications
  WHERE ticket_id = ANY (ticket_ids)
     OR link = ANY (SELECT '/ticket/' || id FROM unnest(ticket_ids) AS id);
  GET DIAGNOSTICS n = ROW_COUNT;
  INSERT INTO qa_test_store_cleared VALUES (7, '... their notifications', n);

  DELETE FROM public.ticket_comments WHERE ticket_id = ANY (ticket_ids);
  GET DIAGNOSTICS n = ROW_COUNT;
  INSERT INTO qa_test_store_cleared VALUES (5, '... their comments', n);

  DELETE FROM public.ticket_feedback WHERE ticket_id = ANY (ticket_ids);
  GET DIAGNOSTICS n = ROW_COUNT;
  INSERT INTO qa_test_store_cleared VALUES (6, '... their feedback', n);

  -- Their status history goes with them.
  DELETE FROM public.tickets WHERE id = ANY (ticket_ids);
  GET DIAGNOSTICS n = ROW_COUNT;
  INSERT INTO qa_test_store_cleared VALUES (4, 'Tickets for the store or its audits', n);

  SELECT count(*) INTO n FROM public.capar_reports WHERE submission_id = ANY (audit_ids);
  INSERT INTO qa_test_store_cleared VALUES (2, 'Their CAPARs', n);

  -- Their CAPARs go with them.
  DELETE FROM public.audit_submissions WHERE id = ANY (audit_ids);
  GET DIAGNOSTICS n = ROW_COUNT;
  INSERT INTO qa_test_store_cleared VALUES (1, 'Audits at QA Test Store (drafts too)', n);

  IF EXISTS (SELECT 1 FROM public.capar_reports WHERE submission_id = ANY (audit_ids) OR store_id = test_store.id) THEN
    RAISE EXCEPTION 'Stopped, nothing deleted: a CAPAR at QA Test Store could not be removed.';
  END IF;
END
$clear$;

COMMIT;

SELECT removed, how_many FROM qa_test_store_cleared ORDER BY step;
