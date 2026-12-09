import { createClient } from '@supabase/supabase-js';
import { supabase } from './supabaseClient';
import { auditBusinessDayKey, isTimeWithinWindow } from '@/lib/dateUtils';

const entityTables = {
  User: 'users', Brand: 'brands', Store: 'stores', Department: 'departments',
  Category: 'categories', SLA: 'slas',
  AutoResponse: 'auto_responses',
  TicketRule: 'ticket_rules', PendingUser: 'pending_users', ChecklistConfig: 'checklist_configs',
  AuditTemplate: 'audit_templates', AuditAssignment: 'audit_assignments', Ticket: 'tickets',
  TicketComment: 'ticket_comments', TicketFeedback: 'ticket_feedback', Notification: 'notifications',
  AuditSubmission: 'audit_submissions',
  TicketStatusHistory: 'ticket_status_history',
  StoreHoliday: 'store_holidays',
  Capar: 'capar_reports',
};

const unwrap = ({ data, error }) => { if (error) throw error; return data; };
const cleanPayload = (payload = {}) => Object.fromEntries(Object.entries(payload).filter(([, v]) => v !== undefined));
const isMissingRpc = (error) => error?.code === 'PGRST202' || /function .* does not exist|schema cache/i.test(error?.message || '');
const profileDisplayName = (profile, fallback = '') => (
  String(profile?.display_name || '').trim()
  || String(profile?.full_name || '').trim()
  || String(profile?.email || fallback || '').trim()
);
const parseSortSpec = (sort) => {
  if (!sort) return null;
  const descending = sort.startsWith('-');
  return { column: descending ? sort.slice(1) : sort, ascending: !descending };
};
const applyFilters = (query, filters = {}) => {
  for (const [key, value] of Object.entries(filters || {})) {
    if (value === undefined) continue;
    if (value === null) query = query.is(key, null);
    else if (Array.isArray(value)) query = value.length ? query.in(key, value) : query.eq(key, '__no_match__');
    else query = query.eq(key, value);
  }
  return query;
};
const addIsoDateDays = (isoDate, days) => {
  if (!isoDate) return null;
  const date = new Date(`${isoDate}T00:00:00Z`);
  if (Number.isNaN(date.getTime())) return isoDate;
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
};

// Supabase's PostgREST layer enforces its own server-side max-rows cap
// (commonly 1000) regardless of the `.limit()` requested here — a single
// `.limit(5000)` call silently comes back with only 1000 rows once the
// table has more than that. Paging with `.range()` in max-rows-sized
// batches is the only way a client-requested limit above that cap actually
// gets honored.
const SERVER_PAGE_SIZE = 1000;

async function fetchPaged(buildBaseQuery, limit, sort) {
  const sortSpec = parseSortSpec(sort);

  // Fits in a single server-side page — identical to the original
  // single-call behavior, no cursor logic needed or gained from.
  if (limit <= SERVER_PAGE_SIZE) {
    let query = buildBaseQuery();
    if (sortSpec) query = query.order(sortSpec.column, { ascending: sortSpec.ascending, nullsFirst: false });
    return unwrap(await query.range(0, limit - 1)) || [];
  }

  // No sort column to key off of — can't safely cursor-paginate (there's no
  // stable ordering to seek within), so fall back to the original OFFSET
  // approach. This should be rare: it only affects unsorted calls that also
  // request more than one server-side page.
  if (!sortSpec) {
    const rows = [];
    let offset = 0;
    while (rows.length < limit) {
      const pageSize = Math.min(SERVER_PAGE_SIZE, limit - rows.length);
      const page = unwrap(await buildBaseQuery().range(offset, offset + pageSize - 1)) || [];
      rows.push(...page);
      if (page.length < pageSize) break;
      offset += pageSize;
    }
    return rows;
  }

  // Keyset (cursor) pagination for the deep multi-page case: each page asks
  // for rows strictly after the previous page's last (sort column, id)
  // pair instead of "skip N rows". This matters because every row an
  // OFFSET skips still costs a full RLS check (see
  // private.can_access_ticket / private.can_access_audit) — with OFFSET,
  // that cost is paid again on every subsequent page, so total work across
  // all pages grows with roughly the square of the page count. Seeking by
  // an indexed column means each row's RLS check is paid exactly once
  // across the whole paginated fetch, no matter how many pages it takes.
  const { column, ascending } = sortSpec;
  const op = ascending ? 'gt' : 'lt';
  const rows = [];
  let cursor = null;

  while (rows.length < limit) {
    const pageSize = Math.min(SERVER_PAGE_SIZE, limit - rows.length);
    let query = buildBaseQuery()
      .order(column, { ascending, nullsFirst: false })
      .order('id', { ascending });

    if (cursor) {
      const val = cursor.value === null || cursor.value === undefined ? null : String(cursor.value);
      query = val === null
        ? query.gt('id', cursor.id)
        : query.or(`${column}.${op}.${val},and(${column}.eq.${val},id.${op}.${cursor.id})`);
    }

    const page = unwrap(await query.limit(pageSize)) || [];
    rows.push(...page);
    if (page.length < pageSize) break;
    const last = page[page.length - 1];
    cursor = { value: last[column], id: last.id };
  }

  return rows;
}

function entityApi(name) {
  const table = entityTables[name];
  if (!table) throw new Error(`Unknown entity: ${String(name)}`);
  return {
    async list(sort, limit = 1000) {
      return fetchPaged(() => supabase.from(table).select('*'), limit, sort);
    },
    async filter(filters, sort, limit = 1000) {
      return fetchPaged(() => applyFilters(supabase.from(table).select('*'), filters), limit, sort);
    },
    async get(id) {
      if (!id) return null;
      const { data, error } = await supabase.from(table).select('*').eq('id', id).maybeSingle();
      if (error) throw error;
      return data;
    },
    async create(payload) {
      const now = new Date().toISOString();
      const row = cleanPayload({ ...payload, id: payload?.id || crypto.randomUUID(), created_date: payload?.created_date || now, updated_date: now });
      return unwrap(await supabase.from(table).insert(row).select().single());
    },
    async update(id, payload) {
      return unwrap(await supabase.from(table).update(cleanPayload({ ...payload, updated_date: new Date().toISOString() })).eq('id', id).select().single());
    },
    async delete(id) { return unwrap(await supabase.from(table).delete().eq('id', id).select()); },
    async bulkUpdate(itemsOrIds, payload) {
      if (!Array.isArray(itemsOrIds) || itemsOrIds.length === 0) return [];

      // Supports both bulkUpdate([id1, id2], payload) and
      // bulkUpdate([{ id, ...changes }, ...]) used by the admin screens.
      if (typeof itemsOrIds[0] === 'object' && itemsOrIds[0] !== null) {
        const results = [];
        for (const item of itemsOrIds) {
          const { id, ...changes } = item;
          if (!id) continue;
          const updated = unwrap(await supabase
            .from(table)
            .update(cleanPayload({ ...changes, updated_date: new Date().toISOString() }))
            .eq('id', id)
            .select()
            .single());
          results.push(updated);
        }
        return results;
      }

      return unwrap(await supabase
        .from(table)
        .update(cleanPayload({ ...payload, updated_date: new Date().toISOString() }))
        .in('id', itemsOrIds)
        .select());
    },
    subscribe(callback) {
      const channel = supabase.channel(`${table}-${crypto.randomUUID()}`)
        .on('postgres_changes', { event: '*', schema: 'public', table }, payload => callback({ ...payload, data: payload.new || payload.old }))
        .subscribe();
      return () => supabase.removeChannel(channel);
    },
  };
}

const entities = new Proxy({}, { get: (_, name) => entityApi(name) });

// Posts a department's configured auto-response as a ticket comment when a
// new ticket lands during that department's active-hours window. Best-effort:
// a lookup failure should never block ticket creation.
async function maybeSendAutoResponse(ticket) {
  const departmentId = ticket?.handling_department_id || ticket?.department_id;
  if (!ticket?.id || !departmentId) return;
  try {
    const responses = await entityApi('AutoResponse').filter({ department_id: departmentId, is_active: true });
    const match = (responses || []).find(r => isTimeWithinWindow(r.start_time, r.end_time));
    if (!match) return;
    const authorName = match.department_name || 'Automated Response';
    await entityApi('TicketComment').create({
      ticket_id: ticket.id,
      content: match.message,
      author_email: 'auto-response@system',
      author_name: authorName,
      is_internal: false,
    });
    await functions.invoke('sendTicketNotification', {
      ticket_id: ticket.id,
      type: 'commented',
      message: `${authorName} posted an auto-response on ticket: ${ticket.title}`,
      created_by: 'auto-response@system',
    }).catch((error) => console.warn('Auto response comment saved, but notification delivery failed:', error));
  } catch (error) {
    console.warn('Auto response skipped:', error);
  }
}

// listSubmissions `fields` options. Dashboards only need scores/counts
// (plus `answers`, for NO findings and the Front Cover breakdown). A QA
// submission's photo URL lists, NO reasons and free-text notes make it many
// times larger and are only needed when one submission is opened —
// SubmissionDetail fetches that full row on demand. Every column here must
// exist on audit_submissions, or PostgREST rejects the whole request.
const AUDIT_SUMMARY_COLUMNS = 'id,created_date,updated_date,template_id,template_title,submission_date,business_date,submitted_by_email,submitted_by_name,brand,location,score,total_items,yes_count,no_count,na_count,audit_type,visit_number,commitment_date,is_draft';
const AUDIT_SUBMISSION_FIELDS = {
  full: '*',
  summary: AUDIT_SUMMARY_COLUMNS,
  summaryWithAnswers: `${AUDIT_SUMMARY_COLUMNS},answers`,
  // Checklist completion only needs which checklist each store did on
  // which day (plus the paging cursor).
  completion: 'id,template_id,template_title,brand,submission_date,created_date,business_date',
};

const auditData = {
  async listGeneratedTickets({ dateFrom = null, dateTo = null, maxRows = 25000 } = {}) {
    const pageSize = 1000;
    const rows = [];
    const databaseDateTo = dateTo ? addIsoDateDays(dateTo, 1) : null;

    // Keyset (cursor) pagination — same reasoning as listSubmissions above:
    // tickets are gated by the tickets_scoped_read RLS policy
    // (private.can_access_ticket per row), so OFFSET would re-pay that cost
    // for every already-returned row on each subsequent page. Tickets
    // generated from the same audit submission can share an identical
    // created_date (same transaction), so the cursor needs the id tiebreak
    // too, not just the timestamp.
    let cursor = null;

    while (rows.length < maxRows) {
      const limit = Math.min(pageSize, maxRows - rows.length);
      let query = supabase
        .from('tickets')
        .select('id,audit_submission_id,audit_template_id,status,created_date,store_name,title')
        .not('audit_submission_id', 'is', null)
        .order('created_date', { ascending: false, nullsFirst: false })
        .order('id', { ascending: false })
        .limit(limit);
      if (dateFrom) {
        query = query.gte('created_date', new Date(`${dateFrom}T00:00:00+08:00`).toISOString());
      }
      if (databaseDateTo) {
        query = query.lt('created_date', new Date(`${databaseDateTo}T05:00:00+08:00`).toISOString());
      }
      if (cursor) {
        query = query.or(`created_date.lt.${cursor.date},and(created_date.eq.${cursor.date},id.lt.${cursor.id})`);
      }

      const page = unwrap(await query) || [];
      rows.push(...page);
      if (page.length < limit) break;

      const last = page[page.length - 1];
      cursor = { date: last.created_date, id: last.id };
    }

    return rows;
  },

  // `templateIds` lets a caller that only cares about a known small set of
  // templates (e.g. QA Dashboard/Store Ranking scoping to just the QA
  // checklists) filter at the database boundary instead of fetching every
  // store's daily operational checklists too and discarding most of them
  // client-side — those vastly outnumber QA submissions, so skipping them
  // server-side is what keeps a wide date range from timing out.
  // `signal` (react-query's) stops paging once the caller no longer wants
  // the result — e.g. the dashboard's date range changed mid-load.
  async listSubmissions({ dateFrom = null, dateTo = null, stores = null, templateId = null, templateIds = null, maxRows = 25000, fields = 'full', withMeta = false, signal = null } = {}) {
    const columns = AUDIT_SUBMISSION_FIELDS[fields] || '*';
    const pageSize = 1000;
    const rows = [];
    // Request one extra calendar day so this source remains compatible with
    // databases that still have the older midnight-based RPC. The final
    // business-date filter below removes unrelated next-day records.
    const databaseDateTo = dateTo ? addIsoDateDays(dateTo, 1) : null;

    // Keyset (cursor) pagination: each page after the first asks for rows
    // strictly before the previous page's last (date, id) pair instead of
    // "skip N rows". A wide date range across every brand/template can be
    // many thousands of rows — with OFFSET, every page re-pays the access
    // check for rows already returned by earlier pages, so total cost grows
    // with roughly the square of the page count. A cursor pays that cost
    // exactly once per row no matter how many pages it takes.
    let cursor = null;
    let fallbackOffset = 0; // only used by the pre-migration fallback below

    while (rows.length < maxRows) {
      signal?.throwIfAborted?.();
      const limit = Math.min(pageSize, maxRows - rows.length);
      let request = supabase.rpc('list_audit_submissions', {
        p_date_from: dateFrom || null,
        p_date_to: databaseDateTo,
        p_store_names: stores?.length ? stores : null,
        p_template_id: templateId || null,
        p_template_ids: templateIds?.length ? templateIds : null,
        p_limit: limit,
        p_offset: 0,
        p_before_date: cursor?.date || null,
        p_before_id: cursor?.id || null,
      });
      if (columns !== '*') request = request.select(columns);
      if (signal) request = request.abortSignal(signal);
      const { data, error } = await request;

      if (error) {
        if (!isMissingRpc(error)) throw error;

        // Backward-compatible fallback while the production migration is being
        // deployed. It still filters and paginates at the database boundary
        // (OFFSET-based — this branch is only hit pre-migration, briefly).
        let query = supabase.from('audit_submissions').select(columns);
        if (dateFrom) query = query.gte('submission_date', new Date(`${dateFrom}T00:00:00+08:00`).toISOString());
        if (databaseDateTo) {
          const exclusiveEnd = new Date(`${databaseDateTo}T00:00:00+08:00`);
          exclusiveEnd.setDate(exclusiveEnd.getDate() + 1);
          query = query.lt('submission_date', exclusiveEnd.toISOString());
        }
        if (templateId) query = query.eq('template_id', templateId);
        if (templateIds?.length) query = query.in('template_id', templateIds);
        if (stores?.length) {
          query = query.or(stores.map(store => `brand.ilike.%${String(store).replace(/[,%()]/g, '')}%`).join(','));
        }
        const fallback = unwrap(await query
          .order('submission_date', { ascending: false, nullsFirst: false })
          .range(fallbackOffset, fallbackOffset + limit - 1)) || [];
        rows.push(...fallback);
        fallbackOffset += limit;
        if (fallback.length < limit) break;
        continue;
      }

      const page = data || [];
      rows.push(...page);
      if (page.length < limit) break;

      // Cursor matches the RPC's own ORDER BY (business_date, id) exactly —
      // see list_audit_submissions for why it sorts by business_date rather
      // than the raw timestamp.
      const last = page[page.length - 1];
      cursor = { date: last.business_date, id: last.id };
    }

    const inRange = rows.filter(row => {
      const businessDay = auditBusinessDayKey(row);
      if (dateFrom && businessDay < dateFrom) return false;
      if (dateTo && businessDay > dateTo) return false;
      return true;
    });
    // withMeta: also say whether maxRows cut the list short — rows come
    // newest first, so it's the earliest days that are incomplete.
    return withMeta ? { rows: inRange, truncated: rows.length >= maxRows } : inRange;
  },

  // Checklist completion for the Audit Dashboard: which checklists each store
  // label did on which business days, grouped by the database
  // (audit_completion_days) — one small result however long the range.
  // Returns { done: [{ label, templateId, days: ['YYYY-MM-DD', …] }] }, or,
  // until that function exists, { submissions } paged the older way, with
  // `truncated` when maxRows cut that list short.
  async completionDays({ dateFrom, dateTo, templateIds = null, maxRows = 40000, signal = null } = {}) {
    let request = supabase.rpc('audit_completion_days', {
      p_date_from: dateFrom,
      p_date_to: dateTo,
      p_template_ids: templateIds?.length ? templateIds : null,
    });
    if (signal) request = request.abortSignal(signal);
    const { data, error } = await request;
    if (!error) {
      const done = (data || []).map(entry => ({
        label: entry.label || '',
        templateId: entry.template_id,
        days: (entry.days || []).map(offset => addIsoDateDays(dateFrom, offset)),
      }));
      return { done, truncated: false };
    }
    if (!isMissingRpc(error)) throw error;
    const { rows, truncated } = await auditData.listSubmissions({
      dateFrom, dateTo, templateIds, fields: 'completion', maxRows, withMeta: true, signal,
    });
    return { submissions: rows, truncated };
  },

  // Every checklist's id plus the two fields isQaConductedTemplate() reads —
  // inactive checklists too, so an older QA audit is still recognized —
  // without each template's sections and items.
  async listTemplateKinds() {
    return unwrap(await supabase.from('audit_templates').select('id,requires_audit_type,checklist_category')) || [];
  },

  async storeTemplateSummary({ dateFrom = null, dateTo = null, stores = null } = {}) {
    const { data, error } = await supabase.rpc('audit_store_template_summary', {
      p_date_from: dateFrom || null,
      p_date_to: dateTo || null,
      p_store_names: stores?.length ? stores : null,
    });
    if (!error) return data || [];
    if (!isMissingRpc(error)) throw error;

    const submissions = await auditData.listSubmissions({ dateFrom, dateTo, stores, maxRows: 25000 });
    const groups = new Map();
    for (const row of submissions) {
      if (!row.brand || !row.template_id || row.score == null) continue;
      const key = `${row.brand}\u0000${row.template_id}`;
      const group = groups.get(key) || {
        brand: row.brand, template_id: row.template_id, template_title: row.template_title,
        total: 0, audit_count: 0, passing_count: 0,
        first_submission: null, latest_submission: null,
      };
      const timestamp = row.submission_date || row.created_date;
      group.total += Number(row.score);
      group.audit_count += 1;
      if (Number(row.score) >= 75) group.passing_count += 1;
      if (!group.first_submission || timestamp < group.first_submission) group.first_submission = timestamp;
      if (!group.latest_submission || timestamp > group.latest_submission) group.latest_submission = timestamp;
      groups.set(key, group);
    }
    return [...groups.values()].map(group => ({
      ...group,
      average_score: group.audit_count ? group.total / group.audit_count : 0,
    }));
  },

  // Computes Audit Dashboard's core numbers (stats, per-template, per-day,
  // per-month, per-store) server-side via GROUP BY instead of fetching
  // every raw submission to the browser — see the migration for why that
  // raw-fetch approach timed out on a month of daily operational checklists.
  // `ownership`: 'corporate' or 'franchise' stores only (sent only when set,
  // so calls without it also work against the older function).
  async dashboardSummary({ dateFrom = null, dateTo = null, brandName = null, storeName = null, templateIds = null, ownership = null } = {}) {
    const { data, error } = await supabase.rpc('audit_dashboard_summary', {
      p_date_from: dateFrom || null,
      p_date_to: dateTo || null,
      p_brand_name: brandName || null,
      p_store_name: storeName || null,
      p_template_ids: templateIds?.length ? templateIds : null,
      ...(ownership ? { p_ownership: ownership } : {}),
    });
    if (error) {
      if (isMissingRpc(error)) {
        throw new Error(ownership
          ? 'The Corporate / Franchise split needs the latest Audit Dashboard migration (store ownership and faster reporting) — run it in Supabase, then reload the schema cache (NOTIFY pgrst, \'reload schema\';).'
          : 'audit_dashboard_summary is not available yet — run its migration in Supabase, then reload the schema cache (NOTIFY pgrst, \'reload schema\';).');
      }
      throw error;
    }
    return data || { stats: null, templateRows: [], dailyRows: [], trendData: [], storeRows: [] };
  },

  // For one checklist: how many times each of its items was answered NO in
  // range — the same audits, access and filters as dashboardSummary.
  async noFindingsByItem({ templateId, dateFrom = null, dateTo = null, brandName = null, storeName = null, ownership = null, signal = null }) {
    let request = supabase.rpc('audit_no_findings_by_item', {
      p_template_id: templateId,
      p_date_from: dateFrom || null,
      p_date_to: dateTo || null,
      p_brand_name: brandName || null,
      p_store_name: storeName || null,
      p_ownership: ownership || null,
    });
    if (signal) request = request.abortSignal(signal);
    const { data, error } = await request;
    if (error) {
      if (isMissingRpc(error)) {
        const missing = new Error('NO Findings by Category needs the latest Audit Dashboard migration (NO findings by item) — run it in Supabase, then reload the schema cache (NOTIFY pgrst, \'reload schema\';).');
        missing.missingRpc = true;
        throw missing;
      }
      throw error;
    }
    return (data || []).map(row => ({ itemId: String(row.item), times: Number(row.no) || 0 }));
  },

  async submitBundle(submission, tickets = []) {
    const { data, error } = await supabase.rpc('submit_audit_bundle', {
      p_submission: cleanPayload(submission),
      p_tickets: tickets.map(cleanPayload),
    });
    if (!error) {
      await Promise.all((data?.tickets || []).map(maybeSendAutoResponse));
      return { ...data, atomic: true };
    }
    if (!isMissingRpc(error)) throw error;

    // Deployment-order fallback: the site remains usable if the frontend is
    // uploaded shortly before the database migration. Apply the migration as
    // soon as possible so future submissions are transactional.
    const savedSubmission = await entityApi('AuditSubmission').create(submission);
    const savedTickets = [];
    for (const ticket of tickets) {
      savedTickets.push(await entityApi('Ticket').create({
        ...ticket,
        audit_submission_id: savedSubmission.id,
        audit_template_id: savedSubmission.template_id,
      }));
    }
    await Promise.all(savedTickets.map(maybeSendAutoResponse));
    return { submission: savedSubmission, tickets: savedTickets, atomic: false };
  },

  // Converts an existing draft row (is_draft=true) into a real submission in
  // place — same validation/ticket-generation as submitBundle, but UPDATEs
  // the draft's own row instead of inserting a new one. No pre-migration
  // fallback: drafts don't exist until this migration is applied, so there's
  // nothing to fall back to.
  async finalizeDraft(submissionId, submission, tickets = []) {
    const { data, error } = await supabase.rpc('finalize_audit_draft', {
      p_submission_id: submissionId,
      p_submission: cleanPayload(submission),
      p_tickets: tickets.map(cleanPayload),
    });
    if (error) throw error;
    await Promise.all((data?.tickets || []).map(maybeSendAutoResponse));
    return { ...data, atomic: true };
  },
};

async function currentProfile() {
  const { data: { user }, error } = await supabase.auth.getUser();
  if (error || !user) throw error || new Error('Authentication required');
  const email = user.email?.trim().toLowerCase();
  const { data: profiles, error: profileError } = await supabase.from('users').select('*').ilike('email', email).limit(1);
  if (profileError) throw profileError;
  const profile = profiles?.[0] || null;
  if (!profile) {
    // No Users row for this login. Admin › Users creates the login and the
    // Users row together, so this login was made some other way (e.g.
    // Supabase's own sign-up). Don't create a row for it: anyone who signs
    // up would walk straight in. ProtectedRoute shows the "not set up"
    // screen (with a Sign out button) for this error.
    const notSetUp = new Error("This login isn't set up in the app yet. Please ask an administrator to give you access.");
    notSetUp.code = 'user_not_registered';
    throw notSetUp;
  }
  if (profile.disabled === true || String(profile.disabled).toLowerCase() === 'true') {
    await supabase.auth.signOut();
    throw new Error('This account has been disabled by an administrator.');
  }
  return { ...profile, email: profile.email?.trim().toLowerCase(), assigned_stores: Array.isArray(profile.assigned_stores) ? profile.assigned_stores : [] };
}

const auth = {
  me: currentProfile,
  async isAuthenticated() { const { data } = await supabase.auth.getSession(); return Boolean(data.session); },
  async loginViaEmailPassword(email, password) { return unwrap(await supabase.auth.signInWithPassword({ email: email.trim().toLowerCase(), password })); },
  async signUp({ email, password, full_name }) { return unwrap(await supabase.auth.signUp({ email: email.trim().toLowerCase(), password, options: { data: { full_name } } })); },
  // Only this device: store logins are shared, and Supabase's default
  // ('global') would sign every device on the account out.
  async logout(redirect = true) { await supabase.auth.signOut({ scope: 'local' }); if (redirect) window.location.replace('/login'); },
  redirectToLogin() { window.location.replace('/login'); },
  async updateMe(payload) { const me = await currentProfile(); return unwrap(await supabase.from('users').update(cleanPayload({ ...payload, updated_date: new Date().toISOString() })).eq('id', me.id).select().single()); },
  async resetPasswordRequest(email) { return unwrap(await supabase.auth.resetPasswordForEmail(email.trim().toLowerCase(), { redirectTo: `${window.location.origin}/reset-password` })); },
  async resetPassword({ newPassword }) { return unwrap(await supabase.auth.updateUser({ password: newPassword })); },
  async resendOtp(email) { return unwrap(await supabase.auth.resend({ type: 'signup', email: email.trim().toLowerCase() })); },
  async verifyOtp({ email, otpCode }) { const data = unwrap(await supabase.auth.verifyOtp({ email: email.trim().toLowerCase(), token: otpCode, type: 'signup' })); return { access_token: data.session?.access_token, ...data }; },
  setToken() {},
};

async function findApprover(departmentId) {
  if (!departmentId) return { approver_email: '', approver_name: '' };
  const { data, error } = await supabase
    .from('users')
    .select('email,full_name,display_name,user_type,is_approver')
    .eq('department_id', departmentId)
    .eq('user_type', 'department_head')
    .eq('is_approver', true)
    .or('disabled.eq.false,disabled.is.null')
    .order('created_date', { ascending: true })
    .limit(1)
    .maybeSingle();
  if (error) throw error;
  return { approver_email: data?.email || '', approver_name: profileDisplayName(data) };
}

const functions = {
  async invoke(name, body = {}) {
    if (name === 'completeFirstLogin') return { data: { isPending: false } };

    if (name === 'initializeNewUser') {
      const { data, error } = await supabase.functions.invoke('initialize-new-user', { body });
      if (error) {
        let message = error.message || 'Unable to create the user.';
        try {
          const details = await error.context?.json();
          message = details?.error || details?.message || message;
        } catch {
          // Keep the SDK error when the response is not JSON.
        }
        throw new Error(message);
      }
      if (data?.error) throw new Error(data.error);
      return { data };
    }

    if (name === 'manageUser') {
      const { data, error } = await supabase.functions.invoke('manage-user', { body });
      if (error) {
        let message = error.message || 'Unable to manage the user.';
        try {
          const details = await error.context?.json();
          message = details?.error || details?.message || message;
        } catch {
          // Keep the SDK error when the response is not JSON.
        }
        throw new Error(message);
      }
      if (data?.error) throw new Error(data.error);
      return { data };
    }

    if (name === 'setUserVerified') {
      const verified = Boolean(body.verified);
      const profile = unwrap(await supabase
        .from('users')
        .update({ is_verified: verified, verified, email_verified: verified, updated_date: new Date().toISOString() })
        .eq('id', body.user_id)
        .select()
        .single());
      return { data: { success: true, profile } };
    }

    if (name === 'findApproverForDepartment') return { data: await findApprover(body.department_id) };
    if (name === 'findDepartmentHead') {
      const found = await findApprover(body.department_id);
      return { data: { dept_head_email: found.approver_email || null, dept_head_name: found.approver_name || null } };
    }

    if (name === 'calculateSLA') {
      const ticketId = body.ticket_id;
      if (!ticketId) throw new Error('ticket_id is required');
      const ticket = unwrap(await supabase.from('tickets').select('*').eq('id', ticketId).single());
      let q = supabase.from('slas').select('*').eq('is_active', true).eq('priority', ticket.priority || 'medium');
      const { data: policies, error: slaError } = await q.order('created_date', { ascending: false });
      if (slaError) throw slaError;
      const policy = (policies || []).find(x => !x.department_id || x.department_id === ticket.handling_department_id || x.department_id === ticket.department_id) || policies?.[0];
      if (!policy) return { data: { success: true, applied: false } };
      const start = new Date(ticket.approved_at || ticket.created_date || Date.now());
      const responseDue = new Date(start.getTime() + Number(policy.response_time_hours || 0) * 3600000).toISOString();
      const resolutionDue = new Date(start.getTime() + Number(policy.resolution_time_hours || 0) * 3600000).toISOString();
      const updated = unwrap(await supabase.from('tickets').update({
        sla_id: policy.id,
        sla_response_due: responseDue,
        sla_resolution_due: resolutionDue,
        sla_response_breached: false,
        sla_resolution_breached: false,
        updated_date: new Date().toISOString(),
      }).eq('id', ticketId).select().single());
      return { data: { success: true, applied: true, ticket: updated } };
    }

    if (name === 'sendTicketNotification') {
      const ticketId = body.ticket_id;
      if (!ticketId) throw new Error('ticket_id is required');
      const { data: notified, error: notifyError } = await supabase.rpc('notify_ticket_participants', {
        p_ticket_id: ticketId,
        p_type: body.type || 'updated',
        p_message: body.message || null,
        p_created_by: body.created_by || null,
      });
      if (!notifyError) return { data: { success: true, recipients: notified || 0 } };
      if (!isMissingRpc(notifyError)) throw notifyError;

      // Compatibility fallback until the production migration is applied.
      const ticket = unwrap(await supabase.from('tickets').select('*').eq('id', ticketId).single());
      const recipients = new Set([ticket.submitter_email, ticket.assigned_to, ticket.approver_email].filter(Boolean).map(x => x.trim().toLowerCase()));
      if (ticket.handling_department_id || ticket.department_id) {
        const deptId = ticket.handling_department_id || ticket.department_id;
        const { data: staff } = await supabase.from('users').select('email').eq('department_id', deptId).in('user_type', ['admin','department_head','staff']);
        (staff || []).forEach(x => x.email && recipients.add(x.email.trim().toLowerCase()));
      }
      const now = new Date().toISOString();
      const rows = [...recipients].map(email => ({
        id: crypto.randomUUID(), created_date: now, updated_date: now,
        created_by: body.created_by || undefined,
        user_email: email, ticket_id: ticketId, type: body.type || 'updated',
        title: `Ticket #${String(ticketId).slice(0,8)} - ${body.type || 'updated'}`,
        message: body.message || `Ticket ${ticket.title} was updated`,
        link: `/ticket/${ticketId}`, is_read: false, is_sample: false,
      }));
      if (rows.length) unwrap(await supabase.from('notifications').insert(rows));
      return { data: { success: true, recipients: rows.length } };
    }

    if (name === 'applyTicketRules') {
      const ticketId = body.ticket_id;
      if (!ticketId) throw new Error('ticket_id is required');
      const ticket = unwrap(await supabase.from('tickets').select('*').eq('id', ticketId).single());
      const { data: rules, error: rulesError } = await supabase.from('ticket_rules').select('*').eq('is_active', true).order('order', { ascending: true });
      if (rulesError) throw rulesError;
      const changes = {};
      for (const rule of rules || []) {
        const conditions = Array.isArray(rule.conditions) ? rule.conditions : [];
        const matches = conditions.every(c => {
          const actual = ticket[c.field];
          if (c.operator === 'equals' || !c.operator) return String(actual ?? '') === String(c.value ?? '');
          if (c.operator === 'contains') return String(actual ?? '').toLowerCase().includes(String(c.value ?? '').toLowerCase());
          if (c.operator === 'not_equals') return String(actual ?? '') !== String(c.value ?? '');
          return true;
        });
        if (!matches) continue;
        for (const action of (Array.isArray(rule.actions) ? rule.actions : [])) {
          if (action.field) changes[action.field] = action.value;
          if (action.type === 'assign' && action.email) changes.assigned_to = action.email;
          if (action.type === 'priority' && action.value) changes.priority = action.value;
          if (action.type === 'status' && action.value) changes.status = action.value;
        }
      }
      if (Object.keys(changes).length) {
        unwrap(await supabase.from('tickets').update({ ...changes, updated_date: new Date().toISOString() }).eq('id', ticketId));
      }
      return { data: { success: true, applied: Object.keys(changes).length > 0, changes } };
    }
    if (name === 'exportDatabaseBackup') {
      const backup = {};
      for (const [entityName, table] of Object.entries(entityTables)) {
        const rows = [];
        const pageSize = 1000;
        for (let offset = 0; ; offset += pageSize) {
          const page = unwrap(await supabase.from(table).select('*').range(offset, offset + pageSize - 1)) || [];
          rows.push(...page);
          if (page.length < pageSize) break;
        }
        backup[entityName] = rows;
      }
      return { data: { exported_at: new Date().toISOString(), tables: backup } };
    }
    if (name === 'exportDatabaseSql') {
      return { data: { success: false, local: true, message: `${name} requires a Supabase Edge Function.` } };
    }
    const { data, error } = await supabase.functions.invoke(name, { body });
    if (error) throw error;
    return { data };
  },
};

const ticketWorkflows = {
  async createManual(ticket) {
    const { data, error } = await supabase.rpc('create_manual_ticket', {
      p_ticket: cleanPayload(ticket),
    });
    const created = !error ? data : (isMissingRpc(error) ? await entityApi('Ticket').create(ticket) : null);
    if (error && !isMissingRpc(error)) throw error;
    await maybeSendAutoResponse(created);
    return created;
  },

  async processApproval(ticketId, action, rejectionReason = null) {
    const { data, error } = await supabase.rpc('process_ticket_approval', {
      p_ticket_id: ticketId,
      p_action: action,
      p_rejection_reason: rejectionReason || null,
    });
    if (!error) return { ticket: data, atomic: true };
    if (!isMissingRpc(error)) throw error;

    // Temporary compatibility for deployments where the frontend arrives just
    // before scale_for_200_stores.sql.
    const me = await currentProfile();
    const ticket = await entityApi('Ticket').get(ticketId);
    if (!ticket) throw new Error('Ticket not found.');

    if (action === 'reject') {
      if (!rejectionReason?.trim()) throw new Error('A rejection reason is required.');
      const updated = await entityApi('Ticket').update(ticketId, {
        approval_status: 'rejected', status: 'open', approver_email: me.email,
        approver_name: profileDisplayName(me), approved_at: new Date().toISOString(),
        rejection_reason: rejectionReason.trim(),
      });
      await entityApi('TicketComment').create({
        ticket_id: ticketId, content: `Ticket rejected by approver: ${rejectionReason.trim()}`,
        author_email: me.email, author_name: profileDisplayName(me), is_internal: false,
      });
      return { ticket: updated, atomic: false };
    }

    let targetDepartmentId = ticket.handling_department_id || ticket.department_id;
    if (ticket.category_id) {
      const category = await entityApi('Category').get(ticket.category_id);
      targetDepartmentId = category?.department_id || targetDepartmentId;
    }
    const head = await findApprover(targetDepartmentId);
    const department = await entityApi('Department').get(targetDepartmentId);
    const updated = await entityApi('Ticket').update(ticketId, {
      approval_status: 'approved', status: 'open', approver_email: me.email,
      approver_name: profileDisplayName(me), approved_at: new Date().toISOString(),
      assigned_to: head.approver_email || null,
      handling_department_id: targetDepartmentId,
      handling_department_name: department?.name || ticket.handling_department_name || '',
    });
    await functions.invoke('calculateSLA', { ticket_id: ticketId });
    return { ticket: updated, atomic: false };
  },
};

const integrations = { Core: {
  async UploadFile({ file }) {
    if (!file) throw new Error('No file selected');
    const maxBytes = 10 * 1024 * 1024;
    const allowedTypes = new Set([
      'image/jpeg', 'image/png', 'image/webp',
      'application/pdf',
      'application/msword',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'application/vnd.ms-excel',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    ]);
    if (file.size > maxBytes) throw new Error('Files must be 10 MB or smaller.');
    if (file.type && !allowedTypes.has(file.type)) throw new Error('This file type is not allowed.');
    const safeName = file.name.replace(/[^a-zA-Z0-9._-]/g, '_');
    const path = `${new Date().toISOString().slice(0,10)}/${crypto.randomUUID()}-${safeName}`;
    unwrap(await supabase.storage.from('attachments').upload(path, file, {
      upsert: false,
      cacheControl: '31536000',
      contentType: file.type || undefined,
    }));
    const { data } = supabase.storage.from('attachments').getPublicUrl(path);
    return { file_url: data.publicUrl };
  },
  async SendEmail(payload) { return functions.invoke('send-email', payload); },
}};

// CAPARs (supabase/migrations/20261204010000_capar_reports.sql). Reading goes
// through the table, which shows each person only the CAPARs of audits they
// can see. Every change goes through the database's step functions, which
// check who is asking and what step the CAPAR is at.
const caparWorkflows = {
  async list({ statuses = null, limit = 1000 } = {}) {
    return entityApi('Capar').filter(statuses ? { status: statuses } : {}, '-updated_date', limit);
  },
  get(id) {
    return entityApi('Capar').get(id);
  },
  async forSubmission(submissionId) {
    if (!submissionId) return null;
    const rows = await entityApi('Capar').filter({ submission_id: submissionId }, null, 1);
    return rows[0] || null;
  },
  // QA: open the CAPAR for a failed audit submitted before CAPARs existed.
  async sendForSubmission(submissionId) {
    return unwrap(await supabase.rpc('capar_send_for_submission', { p_submission_id: submissionId }));
  },
  // The store: save its columns, and with `submit` send them to the AM/OM.
  async saveStore(id, items, submit = false) {
    return unwrap(await supabase.rpc('capar_store_save', { p_capar_id: id, p_items: items, p_submit: submit }));
  },
  // The AM/OM: action 'save', 'submit' (verified, on to QA) or 'return' (to
  // the store, with a reason).
  async verifierAct(id, action, results = [], reason = null) {
    return unwrap(await supabase.rpc('capar_verifier_act', { p_capar_id: id, p_action: action, p_results: results, p_reason: reason }));
  },
  // QA: action 'close' (note = remarks) or 'return' (note = the reason).
  async qaAct(id, action, note = null) {
    return unwrap(await supabase.rpc('capar_qa_act', { p_capar_id: id, p_action: action, p_note: note }));
  },
};

export const base44 = { entities, auth, functions, integrations, audit: auditData, tickets: ticketWorkflows, capar: caparWorkflows, appLogs: { logUserInApp: async () => true } };
