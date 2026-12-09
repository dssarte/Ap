// CAPAR: QA's Corrective & Preventive Action Report (CPAR-1, form
// FCSI-FM-QA-015.1) for a store that failed a QA audit. The database opens
// one for each failed audit and runs every step
// (supabase/migrations/20261204010000_capar_reports.sql). This file holds
// what the screens share: the steps, who acts at each, and the columns.

// The steps, in order. The badge colours follow whose turn it is.
export const CAPAR_STATUSES = {
  with_store: { label: 'With the store', badge: 'bg-amber-100 text-amber-800' },
  with_verifier: { label: 'With the AM/OM', badge: 'bg-sky-100 text-sky-800' },
  with_qa: { label: 'With QA', badge: 'bg-violet-100 text-violet-800' },
  closed: { label: 'Closed', badge: 'bg-emerald-100 text-emerald-800' },
};

export const caparStatusLabel = (status) => CAPAR_STATUSES[status]?.label || status || '';

// A Store Manager's position (users.manager_position), set by admins and
// shown next to "Verified by". The template names all three.
export const MANAGER_POSITIONS = [
  { value: 'area_manager', label: 'Area Manager' },
  { value: 'operations_manager', label: 'Operations Manager' },
  { value: 'franchise_support_officer', label: 'Franchise Support Officer' },
];

export const managerPositionLabel = (value) => MANAGER_POSITIONS.find(p => p.value === value)?.label || '';

const norm = (value) => String(value ?? '').trim().toLowerCase();

const isQaReviewer = (user) => user?.user_type === 'admin' || norm(user?.department_name) === 'quality assurance';

// The signed-in user's part in a CAPAR, by the same rules as the database's
// private.capar_role: 'store' (the store's own account), 'verifier' (a Store
// Manager assigned to the store), 'qa' (Quality Assurance or an admin), or
// null (can only look).
export function caparRole(user, capar) {
  if (!user || !capar) return null;
  if (user.user_type === 'store_manager') {
    const assigned = Array.isArray(user.assigned_stores) ? user.assigned_stores : [];
    return assigned.some(store => norm(store) === norm(capar.store_name)) ? 'verifier' : null;
  }
  if (isQaReviewer(user)) return 'qa';
  if (user.user_type !== 'director'
    && norm(user.store_name)
    && norm(user.store_name) === norm(capar.store_name)
    && (!user.brand_id || !capar.brand_id || user.brand_id === capar.brand_id)) {
    return 'store';
  }
  return null;
}

// The step each part acts at.
export const STEP_FOR_ROLE = { store: 'with_store', verifier: 'with_verifier', qa: 'with_qa' };

// What the signed-in user can do with this CAPAR right now: 'store',
// 'verifier', 'qa', or null when it isn't their turn.
export function caparActionFor(user, capar) {
  const role = caparRole(user, capar);
  return role && STEP_FOR_ROLE[role] === capar?.status ? role : null;
}

// Whose CAPARs this account works on, for the Overview card and the menu:
// a store account ('store'), a Store Manager with stores ('verifier'), or
// QA ('qa'). Directors and everyone else only look.
export function caparQueueRole(user) {
  if (!user) return null;
  if (user.user_type === 'store_manager') {
    return Array.isArray(user.assigned_stores) && user.assigned_stores.length ? 'verifier' : null;
  }
  if (isQaReviewer(user)) return 'qa';
  if (user.user_type !== 'director' && norm(user.store_name)) return 'store';
  return null;
}

// "Your turn" wording, per part.
export const QUEUE_WORDING = {
  store: { one: 'CAPAR to answer', many: 'CAPARs to answer', action: 'Answer' },
  verifier: { one: 'CAPAR to verify', many: 'CAPARs to verify', action: 'Verify' },
  qa: { one: 'CAPAR to check', many: 'CAPARs to check', action: 'Check' },
};

// The store's columns, in the template's order. The photo is the only one
// that may stay empty; the database checks the same before it goes on.
export const STORE_FIELDS = [
  { key: 'root_cause', label: 'Root cause analysis', type: 'text', placeholder: 'Why did this happen?' },
  { key: 'corrective_action', label: 'Corrective action', type: 'text', placeholder: 'What was done to fix it right away?' },
  { key: 'evidence_photos', label: 'Photo of evidence', type: 'photos', optional: true },
  { key: 'date_corrected', label: 'Date corrected', type: 'date' },
  { key: 'preventive_action', label: 'Preventive action', type: 'text', placeholder: 'What will stop it from happening again?' },
  { key: 'implementation_date', label: 'Implementation date', type: 'date' },
  { key: 'responsible_person', label: 'Responsible person', type: 'short', placeholder: 'Name or position' },
];

export const MAX_EVIDENCE_PHOTOS = 5;

const filled = (value) => (Array.isArray(value) ? value.length > 0 : String(value ?? '').trim() !== '');

export const isStoreRowComplete = (row) => STORE_FIELDS.every(field => field.optional || filled(row?.[field.key]));

// The finding, as QA wrote it: their note on the item, or the checklist
// item itself when they left no note.
export const findingText = (row) => String(row?.qa_note || '').trim() || String(row?.item_label || '').trim();

// Only the store's columns, for capar_store_save.
export const storeAnswers = (rows) => (rows || []).map(row => Object.fromEntries([
  ['no', row.no],
  ...STORE_FIELDS.map(field => [field.key, field.type === 'photos' ? (row[field.key] || []) : String(row[field.key] ?? '')]),
]));

// The history entries, in plain words.
export const HISTORY_LABELS = {
  opened: 'CAPAR opened for the store',
  store_submitted: 'Store sent it to the AM/OM',
  verifier_returned: 'AM/OM returned it to the store',
  verified: 'AM/OM verified it and sent it to QA',
  qa_returned: 'QA returned it to the store',
  closed: 'QA closed it',
};

// A day kept as YYYY-MM-DD (the due date, date corrected, implementation
// date) as "Dec 4, 2026". Read as a calendar day rather than a moment, so it
// shows the same day in every browser (Safari can't read "2026-12-04Z").
export function formatCaparDay(value) {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(value || ''));
  if (!match) return '';
  const day = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  return new Intl.DateTimeFormat('en-PH', { timeZone: 'UTC', year: 'numeric', month: 'short', day: 'numeric' }).format(day);
}

// Today in Manila as YYYY-MM-DD, to tell when a CAPAR is overdue.
export const todayInManila = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Manila' }).format(new Date());

// Still with the store after its due date (the audit's commitment date).
export const isCaparOverdue = (capar) => capar?.status === 'with_store'
  && !!capar?.due_date
  && String(capar.due_date).slice(0, 10) < todayInManila();

// "Juan Cruz, Area Manager"
export const verifiedByText = (capar) => [capar?.verified_by_name, managerPositionLabel(capar?.verified_by_position)]
  .filter(Boolean)
  .join(', ');

// The database hasn't had the CAPAR update yet: the screens stay hidden
// rather than showing an error.
export function isCaparUnavailable(error) {
  const message = String(error?.message || '');
  return ['42P01', '42883', 'PGRST202', 'PGRST205'].includes(error?.code)
    || (/capar/i.test(message) && /(does not exist|could not find|schema cache)/i.test(message));
}
