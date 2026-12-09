-- CAPAR: QA's Corrective & Preventive Action Report (CPAR-1, form
-- FCSI-FM-QA-015.1) for a store that failed a QA audit.
--
-- When a graded QA audit of a store (not a draft, not a Walkthrough) scores
-- below its checklist's pass mark, a CAPAR opens for that store with one row
-- per NCF (each NO answer, with QA's note and photos). It then goes:
--   1. with_store     the store's own account fills in the root cause,
--                     corrective action (photo of evidence, date corrected)
--                     and preventive action (implementation date,
--                     responsible person), then sends it to its AM/OM;
--   2. with_verifier  a Store Manager assigned to the store (its Area
--                     Manager, Operations Manager or Franchise Support
--                     Officer) writes the result of verification for each
--                     row and sends it to QA, or returns it to the store with
--                     a reason;
--   3. with_qa        QA closes it, or returns it to the store with a reason
--                     (it then goes store, AM/OM, QA again);
--   4. closed.
-- Checklists that aren't graded (pass mark 0) and Walkthroughs never open
-- one. QA can open one by hand for a failed audit submitted before this
-- update (capar_send_for_submission).
--
-- Each step sends a bell notification that opens the CAPAR.
--
-- Who can see a CAPAR: the same people who can see its audit
-- (private.can_access_audit). Nobody writes the table directly. Every step
-- goes through the functions below, which check who is asking and what step
-- the CAPAR is at.
--
-- Also adds users.manager_position (Area Manager, Operations Manager or
-- Franchise Support Officer) for Store Manager accounts. Admins set it in
-- Administration > Users, and it shows next to "Verified by".
--
-- The app works without this (the CAPAR screens stay hidden), but run it
-- before deploying the matching app update.

BEGIN;

-- 1. A Store Manager's position, shown as who verified a CAPAR. Only admins
--    can change it (private.protect_user_privileges).
ALTER TABLE public.users ADD COLUMN IF NOT EXISTS manager_position text;
ALTER TABLE public.users DROP CONSTRAINT IF EXISTS users_manager_position_check;
ALTER TABLE public.users ADD CONSTRAINT users_manager_position_check
  CHECK (manager_position IS NULL OR manager_position IN ('area_manager', 'operations_manager', 'franchise_support_officer'));

-- 2. The reports. `items` holds the rows, in the template's column order:
--    [{ no, item_id, section, item_label, qa_note, qa_photos,
--       root_cause, corrective_action, evidence_photos, date_corrected,
--       preventive_action, implementation_date, responsible_person,
--       verification_result }]
CREATE TABLE IF NOT EXISTS public.capar_reports (
  id text PRIMARY KEY DEFAULT gen_random_uuid()::text,
  created_date timestamptz NOT NULL DEFAULT now(),
  updated_date timestamptz NOT NULL DEFAULT now(),
  submission_id text NOT NULL REFERENCES public.audit_submissions(id) ON DELETE CASCADE,
  template_id text,
  template_title text,
  store_label text NOT NULL,
  store_id text,
  store_name text NOT NULL,
  brand_id text,
  brand_name text,
  ownership text,
  auditor_email text,
  auditor_name text,
  auditee_name text,
  auditee_position text,
  audit_date timestamptz,
  audit_type text,
  score numeric,
  pass_threshold numeric,
  ncf_count integer NOT NULL DEFAULT 0,
  due_date date,
  status text NOT NULL DEFAULT 'with_store',
  items jsonb NOT NULL DEFAULT '[]'::jsonb,
  last_return jsonb,
  store_submitted_at timestamptz,
  store_submitted_by_email text,
  store_submitted_by_name text,
  verified_at timestamptz,
  verified_by_email text,
  verified_by_name text,
  verified_by_position text,
  closed_at timestamptz,
  closed_by_email text,
  closed_by_name text,
  qa_remarks text,
  history jsonb NOT NULL DEFAULT '[]'::jsonb,
  CONSTRAINT capar_reports_submission_unique UNIQUE (submission_id),
  CONSTRAINT capar_reports_status_check CHECK (status IN ('with_store', 'with_verifier', 'with_qa', 'closed')),
  CONSTRAINT capar_reports_items_check CHECK (jsonb_typeof(items) = 'array'),
  CONSTRAINT capar_reports_history_check CHECK (jsonb_typeof(history) = 'array')
);

CREATE INDEX IF NOT EXISTS capar_reports_status_idx ON public.capar_reports (status, updated_date DESC);
CREATE INDEX IF NOT EXISTS capar_reports_store_idx ON public.capar_reports (lower(store_name));

ALTER TABLE public.capar_reports ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS capar_reports_read ON public.capar_reports;
CREATE POLICY capar_reports_read ON public.capar_reports
FOR SELECT TO authenticated
USING (private.can_access_audit(store_label, auditor_email));

REVOKE ALL ON public.capar_reports FROM anon, authenticated;
GRANT SELECT ON public.capar_reports TO authenticated;

-- 3. Helpers.

-- The signed-in user's name, for "Verified by" and the history.
CREATE OR REPLACE FUNCTION private.capar_current_name()
RETURNS text
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT coalesce(
    nullif(btrim(profile ->> 'display_name'), ''),
    nullif(btrim(profile ->> 'full_name'), ''),
    nullif(private.current_email(), ''),
    'System'
  )
  FROM (SELECT private.current_profile() AS profile) AS me
$$;

-- A store's own accounts (not Store Managers, admins or directors).
CREATE OR REPLACE FUNCTION private.capar_store_emails(p_store_name text, p_brand_id text)
RETURNS text[]
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT coalesce(array_agg(DISTINCT lower(btrim(u.email))), '{}')
  FROM public.users AS u
  WHERE nullif(btrim(coalesce(u.email, '')), '') IS NOT NULL
    AND coalesce(u.user_type, '') NOT IN ('store_manager', 'admin', 'director')
    AND lower(btrim(coalesce(u.store_name, ''))) = lower(btrim(coalesce(p_store_name, '')))
    AND (u.brand_id IS NULL OR p_brand_id IS NULL OR u.brand_id = p_brand_id)
    AND lower(coalesce(u.disabled::text, '')) <> 'true'
$$;

-- The Store Managers assigned to a store: its AM / OM / FSO.
CREATE OR REPLACE FUNCTION private.capar_verifier_emails(p_store_name text)
RETURNS text[]
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT coalesce(array_agg(DISTINCT lower(btrim(u.email))), '{}')
  FROM public.users AS u
  WHERE u.user_type = 'store_manager'
    AND nullif(btrim(coalesce(u.email, '')), '') IS NOT NULL
    AND lower(coalesce(u.disabled::text, '')) <> 'true'
    AND jsonb_typeof(to_jsonb(u.assigned_stores)) = 'array'
    AND EXISTS (
      SELECT 1
      FROM jsonb_array_elements_text(to_jsonb(u.assigned_stores)) AS assigned(store_name)
      WHERE lower(btrim(assigned.store_name)) = lower(btrim(coalesce(p_store_name, '')))
    )
$$;

-- One bell notification per address, opening the CAPAR when clicked.
CREATE OR REPLACE FUNCTION private.capar_notify(p_emails text[], p_capar_id text, p_title text, p_message text)
RETURNS void
LANGUAGE sql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
  INSERT INTO public.notifications (id, created_date, updated_date, created_by, user_email, title, message, type, link, is_read)
  SELECT gen_random_uuid()::text, now(), now(), nullif(private.current_email(), ''), recipient.email,
         p_title, p_message, 'capar', '/Capar?id=' || p_capar_id, false
  FROM (
    SELECT DISTINCT lower(btrim(address)) AS email
    FROM unnest(coalesce(p_emails, '{}')) AS address
  ) AS recipient
  WHERE recipient.email <> ''
$$;

-- The signed-in user's part in a CAPAR: 'store' (the store's own account),
-- 'verifier' (a Store Manager assigned to the store), 'qa' (Quality
-- Assurance or an admin), or NULL (can only look).
CREATE OR REPLACE FUNCTION private.capar_role(p_store_name text, p_brand_id text)
RETURNS text
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  profile jsonb := private.current_profile();
  user_type text := coalesce(profile ->> 'user_type', '');
BEGIN
  IF user_type = 'store_manager' THEN
    IF jsonb_typeof(profile -> 'assigned_stores') = 'array' AND EXISTS (
      SELECT 1
      FROM jsonb_array_elements_text(profile -> 'assigned_stores') AS assigned(store_name)
      WHERE lower(btrim(assigned.store_name)) = lower(btrim(coalesce(p_store_name, '')))
    ) THEN
      RETURN 'verifier';
    END IF;
    RETURN NULL;
  END IF;

  IF private.is_qa_or_admin() THEN
    RETURN 'qa';
  END IF;

  IF user_type NOT IN ('admin', 'director')
     AND nullif(btrim(coalesce(profile ->> 'store_name', '')), '') IS NOT NULL
     AND lower(btrim(profile ->> 'store_name')) = lower(btrim(coalesce(p_store_name, '')))
     AND (nullif(profile ->> 'brand_id', '') IS NULL OR p_brand_id IS NULL OR profile ->> 'brand_id' = p_brand_id) THEN
    RETURN 'store';
  END IF;

  RETURN NULL;
END;
$$;

-- A typed value from the app: text, trimmed and capped.
CREATE OR REPLACE FUNCTION private.capar_text(p_value jsonb, p_max integer DEFAULT 2000)
RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT left(btrim(CASE WHEN jsonb_typeof(p_value) = 'string' THEN p_value #>> '{}' ELSE '' END), p_max)
$$;

-- A date from the app as YYYY-MM-DD, or '' when it isn't a real date.
CREATE OR REPLACE FUNCTION private.capar_date(p_value jsonb)
RETURNS text
LANGUAGE plpgsql
IMMUTABLE
SET search_path = ''
AS $$
DECLARE
  typed text := btrim(CASE WHEN jsonb_typeof(p_value) = 'string' THEN p_value #>> '{}' ELSE '' END);
BEGIN
  IF typed !~ '^\d{4}-\d{2}-\d{2}$' THEN
    RETURN '';
  END IF;
  RETURN to_char(typed::date, 'YYYY-MM-DD');
EXCEPTION WHEN others THEN
  RETURN '';
END;
$$;

-- Photo links from the app: web addresses only, at most 5.
CREATE OR REPLACE FUNCTION private.capar_photos(p_value jsonb)
RETURNS jsonb
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT coalesce(jsonb_agg(kept.url ORDER BY kept.ord), '[]'::jsonb)
  FROM (
    SELECT btrim(photo.value #>> '{}') AS url, photo.ord
    FROM jsonb_array_elements(CASE WHEN jsonb_typeof(p_value) = 'array' THEN p_value ELSE '[]'::jsonb END)
      WITH ORDINALITY AS photo(value, ord)
    WHERE jsonb_typeof(photo.value) = 'string'
      AND btrim(photo.value #>> '{}') ~* '^https?://'
      AND length(photo.value #>> '{}') <= 2000
    ORDER BY photo.ord
    LIMIT 5
  ) AS kept
$$;

-- 4. Opening a CAPAR for one finalized audit, when it needs one: a graded QA
--    checklist (not a Walkthrough) of a store, scored below its pass mark.
--    Returns the CAPAR's id (the existing one if it's already open), or
--    NULL when the audit doesn't need one.
CREATE OR REPLACE FUNCTION private.capar_open(p_submission_id text)
RETURNS text
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  sub public.audit_submissions%ROWTYPE;
  tpl public.audit_templates%ROWTYPE;
  store_row record;
  threshold numeric;
  label text;
  ncf_rows jsonb;
  ncf_total integer;
  capar_id text;
  checklist text;
BEGIN
  SELECT c.id INTO capar_id FROM public.capar_reports AS c WHERE c.submission_id = p_submission_id;
  IF capar_id IS NOT NULL THEN
    RETURN capar_id;
  END IF;

  SELECT * INTO sub FROM public.audit_submissions AS s WHERE s.id = p_submission_id;
  IF NOT FOUND OR sub.is_draft IS TRUE OR sub.score IS NULL
     OR lower(coalesce(sub.audit_type, '')) = 'walkthrough' THEN
    RETURN NULL;
  END IF;

  SELECT * INTO tpl FROM public.audit_templates AS t WHERE t.id = sub.template_id;
  IF NOT FOUND OR NOT coalesce(tpl.requires_audit_type, false) THEN
    RETURN NULL;
  END IF;

  -- Same pass mark as the app: the checklist's own, 75% if it has none, and
  -- 0 means it isn't graded pass/fail.
  threshold := coalesce(tpl.pass_threshold, 75);
  IF threshold = 0 OR sub.score >= threshold THEN
    RETURN NULL;
  END IF;

  -- The audited store, from the audit's "Brand - Store" or
  -- "Brand - Store, Location" label. Commissaries and warehouses aren't
  -- stores and have no store account, so they don't get one.
  label := btrim(coalesce(sub.brand, ''));
  SELECT st.id, btrim(st.store_name) AS store_name, st.brand_id, st.brand_name, st.ownership
  INTO store_row
  FROM public.stores AS st
  WHERE coalesce(st.kind, 'store') = 'store'
    AND nullif(btrim(coalesce(st.store_name, '')), '') IS NOT NULL
    AND (
      lower(label) = lower(btrim(coalesce(st.brand_name, '')) || ' - ' || btrim(st.store_name))
      OR starts_with(lower(label), lower(btrim(coalesce(st.brand_name, '')) || ' - ' || btrim(st.store_name)) || ',')
    )
  ORDER BY (st.is_active IS TRUE) DESC, length(st.store_name) DESC
  LIMIT 1;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  -- One row per NO answer, numbered in checklist order.
  WITH ncf AS (
    SELECT
      sec.ord AS section_ord,
      itm.ord AS item_ord,
      btrim(coalesce(sec.section ->> 'title', '')) AS section_title,
      itm.item ->> 'id' AS item_id,
      btrim(coalesce(itm.item ->> 'label', '')) AS item_label
    FROM jsonb_array_elements(CASE WHEN jsonb_typeof(tpl.sections) = 'array' THEN tpl.sections ELSE '[]'::jsonb END)
      WITH ORDINALITY AS sec(section, ord)
    CROSS JOIN LATERAL jsonb_array_elements(
      CASE WHEN jsonb_typeof(sec.section -> 'items') = 'array' THEN sec.section -> 'items' ELSE '[]'::jsonb END
    ) WITH ORDINALITY AS itm(item, ord)
    WHERE itm.item ->> 'id' IS NOT NULL
      AND coalesce(sub.answers, '{}'::jsonb) ->> (itm.item ->> 'id') = 'NO'
  ),
  numbered AS (
    SELECT row_number() OVER (ORDER BY ncf.section_ord, ncf.item_ord) AS row_no, ncf.*
    FROM ncf
  )
  SELECT
    coalesce(jsonb_agg(jsonb_build_object(
      'no', n.row_no,
      'item_id', n.item_id,
      'section', n.section_title,
      'item_label', n.item_label,
      'qa_note', CASE WHEN jsonb_typeof(sub.no_comments -> n.item_id) = 'string' THEN btrim(sub.no_comments ->> n.item_id) ELSE '' END,
      'qa_photos', CASE WHEN jsonb_typeof(sub.item_photos -> n.item_id) = 'array' THEN sub.item_photos -> n.item_id ELSE '[]'::jsonb END,
      'root_cause', '',
      'corrective_action', '',
      'evidence_photos', '[]'::jsonb,
      'date_corrected', '',
      'preventive_action', '',
      'implementation_date', '',
      'responsible_person', '',
      'verification_result', ''
    ) ORDER BY n.row_no), '[]'::jsonb),
    count(*)
  INTO ncf_rows, ncf_total
  FROM numbered AS n;

  IF ncf_total = 0 THEN
    RETURN NULL;
  END IF;

  checklist := coalesce(nullif(btrim(sub.template_title), ''), nullif(btrim(tpl.title), ''), 'QA audit');
  capar_id := gen_random_uuid()::text;

  INSERT INTO public.capar_reports (
    id, submission_id, template_id, template_title, store_label, store_id, store_name, brand_id, brand_name,
    ownership, auditor_email, auditor_name, auditee_name, auditee_position, audit_date, audit_type,
    score, pass_threshold, ncf_count, due_date, status, items, history
  ) VALUES (
    capar_id, sub.id, sub.template_id, checklist, label, store_row.id, store_row.store_name,
    store_row.brand_id, store_row.brand_name,
    CASE WHEN store_row.ownership = 'franchise' THEN 'franchise' ELSE 'corporate' END,
    nullif(lower(btrim(coalesce(sub.submitted_by_email, ''))), ''), nullif(btrim(coalesce(sub.submitted_by_name, '')), ''),
    nullif(btrim(coalesce(sub.signature2_name, '')), ''), nullif(btrim(coalesce(sub.signature2_position, '')), ''),
    coalesce(sub.submission_date, sub.created_date), sub.audit_type,
    sub.score, threshold, ncf_total,
    nullif(private.capar_date(to_jsonb(sub.commitment_date::text)), '')::date,
    'with_store', ncf_rows,
    jsonb_build_array(jsonb_build_object(
      'at', now(), 'action', 'opened',
      'by_email', nullif(private.current_email(), ''), 'by_name', private.capar_current_name()
    ))
  )
  ON CONFLICT (submission_id) DO NOTHING;

  -- Opened at the same moment by another request: that one notified.
  IF NOT FOUND THEN
    SELECT c.id INTO capar_id FROM public.capar_reports AS c WHERE c.submission_id = p_submission_id;
    RETURN capar_id;
  END IF;

  PERFORM private.capar_notify(
    private.capar_store_emails(store_row.store_name, store_row.brand_id),
    capar_id,
    'CAPAR needed: ' || checklist,
    format(
      '%s scored %s%% (pass mark %s%%). Fill in the corrective and preventive actions for %s NCF%s.',
      store_row.store_name, trim_scale(round(sub.score, 2)), trim_scale(threshold),
      ncf_total, CASE WHEN ncf_total = 1 THEN '' ELSE 's' END
    )
  );

  RETURN capar_id;
END;
$$;

-- Opens the CAPAR when an audit is submitted, or a draft is finalized. A
-- problem here must never stop the audit itself from saving, so it's only
-- logged.
CREATE OR REPLACE FUNCTION private.capar_on_audit_submitted()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF NEW.is_draft IS TRUE THEN
    RETURN NULL;
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.is_draft IS NOT TRUE THEN
    RETURN NULL;
  END IF;

  BEGIN
    PERFORM private.capar_open(NEW.id);
  EXCEPTION WHEN others THEN
    RAISE WARNING 'CAPAR not opened for audit %: %', NEW.id, SQLERRM;
  END;
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS audit_submissions_open_capar ON public.audit_submissions;
CREATE TRIGGER audit_submissions_open_capar
AFTER INSERT OR UPDATE OF is_draft ON public.audit_submissions
FOR EACH ROW EXECUTE FUNCTION private.capar_on_audit_submitted();

-- 5. The steps, called from the app.

-- QA: open the CAPAR for a failed audit by hand, e.g. one submitted before
-- this update. Returns the CAPAR's id.
CREATE OR REPLACE FUNCTION public.capar_send_for_submission(p_submission_id text)
RETURNS text
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  capar_id text;
BEGIN
  IF NOT private.is_qa_or_admin() THEN
    RAISE EXCEPTION 'Only Quality Assurance can send a CAPAR';
  END IF;
  capar_id := private.capar_open(p_submission_id);
  IF capar_id IS NULL THEN
    RAISE EXCEPTION 'This audit doesn''t need a CAPAR: it passed, isn''t graded, or isn''t a store''s audit';
  END IF;
  RETURN capar_id;
END;
$$;

-- The store: save its answers, and with p_submit send them to its AM/OM.
-- p_items: [{ no, root_cause, corrective_action, evidence_photos,
-- date_corrected, preventive_action, implementation_date,
-- responsible_person }]. Only these columns are taken; QA's finding and the
-- AM/OM's result stay as they are.
CREATE OR REPLACE FUNCTION public.capar_store_save(p_capar_id text, p_items jsonb, p_submit boolean DEFAULT false)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  capar public.capar_reports%ROWTYPE;
  merged jsonb;
  incomplete text;
  actor_email text := nullif(private.current_email(), '');
  actor_name text := private.capar_current_name();
BEGIN
  SELECT * INTO capar FROM public.capar_reports AS c WHERE c.id = p_capar_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'CAPAR not found';
  END IF;
  IF private.capar_role(capar.store_name, capar.brand_id) IS DISTINCT FROM 'store' THEN
    RAISE EXCEPTION 'Only % can fill in this CAPAR', capar.store_name;
  END IF;
  IF capar.status <> 'with_store' THEN
    RAISE EXCEPTION 'This CAPAR was already sent on. Refresh the page to see where it is.';
  END IF;

  SELECT coalesce(jsonb_agg(
    CASE WHEN answer.value IS NULL THEN row_item.item ELSE row_item.item || jsonb_build_object(
      'root_cause', private.capar_text(answer.value -> 'root_cause'),
      'corrective_action', private.capar_text(answer.value -> 'corrective_action'),
      'evidence_photos', private.capar_photos(answer.value -> 'evidence_photos'),
      'date_corrected', private.capar_date(answer.value -> 'date_corrected'),
      'preventive_action', private.capar_text(answer.value -> 'preventive_action'),
      'implementation_date', private.capar_date(answer.value -> 'implementation_date'),
      'responsible_person', private.capar_text(answer.value -> 'responsible_person', 200)
    ) END
    ORDER BY row_item.ord
  ), '[]'::jsonb)
  INTO merged
  FROM jsonb_array_elements(capar.items) WITH ORDINALITY AS row_item(item, ord)
  LEFT JOIN LATERAL (
    SELECT given.value
    FROM jsonb_array_elements(CASE WHEN jsonb_typeof(p_items) = 'array' THEN p_items ELSE '[]'::jsonb END) AS given(value)
    WHERE given.value ->> 'no' = row_item.item ->> 'no'
    LIMIT 1
  ) AS answer ON true;

  IF NOT p_submit THEN
    UPDATE public.capar_reports AS c SET items = merged, updated_date = now()
    WHERE c.id = capar.id
    RETURNING * INTO capar;
    RETURN to_jsonb(capar);
  END IF;

  -- Every column but the photo is needed before it goes on.
  SELECT string_agg(checked.item ->> 'no', ', ' ORDER BY (checked.item ->> 'no')::integer)
  INTO incomplete
  FROM jsonb_array_elements(merged) AS checked(item)
  WHERE coalesce(checked.item ->> 'root_cause', '') = ''
     OR coalesce(checked.item ->> 'corrective_action', '') = ''
     OR coalesce(checked.item ->> 'date_corrected', '') = ''
     OR coalesce(checked.item ->> 'preventive_action', '') = ''
     OR coalesce(checked.item ->> 'implementation_date', '') = ''
     OR coalesce(checked.item ->> 'responsible_person', '') = '';
  IF incomplete IS NOT NULL THEN
    RAISE EXCEPTION 'Fill in every column first. Still blank: NCF %', incomplete;
  END IF;

  -- Sent to nobody it would sit where no one can act on it.
  IF cardinality(private.capar_verifier_emails(capar.store_name)) = 0 THEN
    RAISE EXCEPTION 'No AM/OM is assigned to % yet, so there''s no one to send it to. Ask an admin to assign one, then send it again.', capar.store_name;
  END IF;

  UPDATE public.capar_reports AS c SET
    items = merged,
    status = 'with_verifier',
    store_submitted_at = now(),
    store_submitted_by_email = actor_email,
    store_submitted_by_name = actor_name,
    updated_date = now(),
    history = c.history || jsonb_build_array(jsonb_build_object(
      'at', now(), 'action', 'store_submitted', 'by_email', actor_email, 'by_name', actor_name
    ))
  WHERE c.id = capar.id
  RETURNING * INTO capar;

  PERFORM private.capar_notify(
    private.capar_verifier_emails(capar.store_name),
    capar.id,
    'CAPAR to verify: ' || capar.store_name,
    format('%s answered the CAPAR for %s. Check their actions and verify them.', capar.store_name, capar.template_title)
  );

  RETURN to_jsonb(capar);
END;
$$;

-- The AM/OM: p_action 'save' keeps their results, 'submit' verifies and
-- sends to QA (every row needs a result), 'return' sends it back to the
-- store with p_reason. p_results: [{ no, verification_result }].
CREATE OR REPLACE FUNCTION public.capar_verifier_act(
  p_capar_id text,
  p_action text,
  p_results jsonb DEFAULT '[]'::jsonb,
  p_reason text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  capar public.capar_reports%ROWTYPE;
  merged jsonb;
  incomplete text;
  actor_email text := nullif(private.current_email(), '');
  actor_name text := private.capar_current_name();
  actor_position text := nullif(private.current_profile() ->> 'manager_position', '');
  reason text := left(btrim(coalesce(p_reason, '')), 2000);
BEGIN
  IF p_action IS NULL OR p_action NOT IN ('save', 'submit', 'return') THEN
    RAISE EXCEPTION 'Unknown CAPAR action: %', p_action;
  END IF;
  SELECT * INTO capar FROM public.capar_reports AS c WHERE c.id = p_capar_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'CAPAR not found';
  END IF;
  IF private.capar_role(capar.store_name, capar.brand_id) IS DISTINCT FROM 'verifier' THEN
    RAISE EXCEPTION 'Only a Store Manager assigned to % can verify this CAPAR', capar.store_name;
  END IF;
  IF capar.status <> 'with_verifier' THEN
    RAISE EXCEPTION 'This CAPAR isn''t waiting for verification. Refresh the page to see where it is.';
  END IF;

  SELECT coalesce(jsonb_agg(
    CASE WHEN given_result.value IS NULL THEN row_item.item ELSE row_item.item || jsonb_build_object(
      'verification_result', private.capar_text(given_result.value -> 'verification_result')
    ) END
    ORDER BY row_item.ord
  ), '[]'::jsonb)
  INTO merged
  FROM jsonb_array_elements(capar.items) WITH ORDINALITY AS row_item(item, ord)
  LEFT JOIN LATERAL (
    SELECT given.value
    FROM jsonb_array_elements(CASE WHEN jsonb_typeof(p_results) = 'array' THEN p_results ELSE '[]'::jsonb END) AS given(value)
    WHERE given.value ->> 'no' = row_item.item ->> 'no'
    LIMIT 1
  ) AS given_result ON true;

  IF p_action = 'save' THEN
    UPDATE public.capar_reports AS c SET items = merged, updated_date = now()
    WHERE c.id = capar.id
    RETURNING * INTO capar;
    RETURN to_jsonb(capar);
  END IF;

  IF p_action = 'return' THEN
    IF reason = '' THEN
      RAISE EXCEPTION 'Write why you''re returning it to the store';
    END IF;
    UPDATE public.capar_reports AS c SET
      items = merged,
      status = 'with_store',
      last_return = jsonb_build_object(
        'at', now(), 'by_role', 'verifier', 'by_email', actor_email, 'by_name', actor_name,
        'by_position', actor_position, 'reason', reason
      ),
      updated_date = now(),
      history = c.history || jsonb_build_array(jsonb_build_object(
        'at', now(), 'action', 'verifier_returned', 'by_email', actor_email, 'by_name', actor_name, 'note', reason
      ))
    WHERE c.id = capar.id
    RETURNING * INTO capar;

    PERFORM private.capar_notify(
      private.capar_store_emails(capar.store_name, capar.brand_id),
      capar.id,
      'CAPAR returned: ' || capar.template_title,
      format('%s sent the CAPAR back: %s', actor_name, reason)
    );
    RETURN to_jsonb(capar);
  END IF;

  SELECT string_agg(checked.item ->> 'no', ', ' ORDER BY (checked.item ->> 'no')::integer)
  INTO incomplete
  FROM jsonb_array_elements(merged) AS checked(item)
  WHERE coalesce(checked.item ->> 'verification_result', '') = '';
  IF incomplete IS NOT NULL THEN
    RAISE EXCEPTION 'Write the result of verification for every NCF first. Still blank: NCF %', incomplete;
  END IF;

  UPDATE public.capar_reports AS c SET
    items = merged,
    status = 'with_qa',
    verified_at = now(),
    verified_by_email = actor_email,
    verified_by_name = actor_name,
    verified_by_position = actor_position,
    updated_date = now(),
    history = c.history || jsonb_build_array(jsonb_build_object(
      'at', now(), 'action', 'verified', 'by_email', actor_email, 'by_name', actor_name
    ))
  WHERE c.id = capar.id
  RETURNING * INTO capar;

  PERFORM private.capar_notify(
    ARRAY[capar.auditor_email],
    capar.id,
    'CAPAR to check: ' || capar.store_name,
    format('%s verified the CAPAR for %s. It''s ready for your check.', actor_name, capar.template_title)
  );

  RETURN to_jsonb(capar);
END;
$$;

-- QA: 'close' it (p_note = optional remarks) or 'return' it to the store
-- (p_note = the reason, required).
CREATE OR REPLACE FUNCTION public.capar_qa_act(p_capar_id text, p_action text, p_note text DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  capar public.capar_reports%ROWTYPE;
  actor_email text := nullif(private.current_email(), '');
  actor_name text := private.capar_current_name();
  note text := left(btrim(coalesce(p_note, '')), 2000);
BEGIN
  IF p_action IS NULL OR p_action NOT IN ('close', 'return') THEN
    RAISE EXCEPTION 'Unknown CAPAR action: %', p_action;
  END IF;
  SELECT * INTO capar FROM public.capar_reports AS c WHERE c.id = p_capar_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'CAPAR not found';
  END IF;
  IF NOT private.is_qa_or_admin() THEN
    RAISE EXCEPTION 'Only Quality Assurance can check a CAPAR';
  END IF;
  IF capar.status <> 'with_qa' THEN
    RAISE EXCEPTION 'This CAPAR isn''t waiting for QA. Refresh the page to see where it is.';
  END IF;

  IF p_action = 'return' THEN
    IF note = '' THEN
      RAISE EXCEPTION 'Write why you''re returning it to the store';
    END IF;
    UPDATE public.capar_reports AS c SET
      status = 'with_store',
      last_return = jsonb_build_object(
        'at', now(), 'by_role', 'qa', 'by_email', actor_email, 'by_name', actor_name, 'reason', note
      ),
      verified_at = NULL,
      verified_by_email = NULL,
      verified_by_name = NULL,
      verified_by_position = NULL,
      updated_date = now(),
      history = c.history || jsonb_build_array(jsonb_build_object(
        'at', now(), 'action', 'qa_returned', 'by_email', actor_email, 'by_name', actor_name, 'note', note
      ))
    WHERE c.id = capar.id
    RETURNING * INTO capar;

    PERFORM private.capar_notify(
      private.capar_store_emails(capar.store_name, capar.brand_id),
      capar.id,
      'CAPAR returned by QA: ' || capar.template_title,
      format('%s sent the CAPAR back: %s', actor_name, note)
    );
    RETURN to_jsonb(capar);
  END IF;

  UPDATE public.capar_reports AS c SET
    status = 'closed',
    qa_remarks = nullif(note, ''),
    closed_at = now(),
    closed_by_email = actor_email,
    closed_by_name = actor_name,
    updated_date = now(),
    history = c.history || jsonb_build_array(jsonb_build_object(
      'at', now(), 'action', 'closed', 'by_email', actor_email, 'by_name', actor_name, 'note', nullif(note, '')
    ))
  WHERE c.id = capar.id
  RETURNING * INTO capar;

  PERFORM private.capar_notify(
    private.capar_store_emails(capar.store_name, capar.brand_id) || ARRAY[capar.verified_by_email],
    capar.id,
    'CAPAR closed: ' || capar.store_name,
    format('%s closed the CAPAR for %s.', actor_name, capar.template_title)
  );

  RETURN to_jsonb(capar);
END;
$$;

-- 6. Access to the functions.
REVOKE ALL ON FUNCTION private.capar_current_name() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION private.capar_store_emails(text, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION private.capar_verifier_emails(text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION private.capar_notify(text[], text, text, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION private.capar_role(text, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION private.capar_text(jsonb, integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION private.capar_date(jsonb) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION private.capar_photos(jsonb) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION private.capar_open(text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION private.capar_on_audit_submitted() FROM PUBLIC, anon, authenticated;

REVOKE ALL ON FUNCTION public.capar_send_for_submission(text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.capar_store_save(text, jsonb, boolean) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.capar_verifier_act(text, text, jsonb, text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.capar_qa_act(text, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.capar_send_for_submission(text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.capar_store_save(text, jsonb, boolean) TO authenticated;
GRANT EXECUTE ON FUNCTION public.capar_verifier_act(text, text, jsonb, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.capar_qa_act(text, text, text) TO authenticated;

COMMIT;

NOTIFY pgrst, 'reload schema';

-- Check: expect true, true, 4, true.
SELECT
  to_regclass('public.capar_reports') IS NOT NULL AS capar_table,
  EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgname = 'audit_submissions_open_capar' AND tgrelid = 'public.audit_submissions'::regclass
  ) AS opens_on_submit,
  (
    SELECT count(*) FROM pg_proc AS p JOIN pg_namespace AS n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.proname IN ('capar_send_for_submission', 'capar_store_save', 'capar_verifier_act', 'capar_qa_act')
  ) AS step_functions,
  EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'users' AND column_name = 'manager_position'
  ) AS manager_position_column;
