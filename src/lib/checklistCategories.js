// Conduct Audit groups checklists into these top-level tabs. Separate axis
// from a template's `template_group` (brand-based, used by the admin
// template editor's own tabs) — a single brand can have templates split
// across several of these categories (e.g. Angel's Pizza has a Store Audit
// checklist, a Punchlist, AND a Mystery Shopper checklist).
//
// The 'qa' category was merged into 'store_audit' (one tab instead of two) —
// `value` stays as 'mayon' under the new "Head Office" label to avoid a
// migration, same as audit_type's internal codes ('follow_up') differing
// from their display labels ('Follow-up').
export const CHECKLIST_CATEGORIES = [
  { value: 'mystery_shopper', label: 'Mystery Shopper' },
  { value: 'store_audit', label: 'Store Audit' },
  { value: 'punchlist', label: 'Store Punchlist' },
  { value: 'commissary', label: 'Commissary' },
  { value: 'warehouse', label: 'Warehouse' },
  { value: 'mayon', label: 'Head Office' },
];

export const CHECKLIST_CATEGORY_LABELS = Object.fromEntries(
  CHECKLIST_CATEGORIES.map(c => [c.value, c.label])
);

const KNOWN_CATEGORY_VALUES = new Set(CHECKLIST_CATEGORIES.map(c => c.value));

// Falls back to 'store_audit' for anything not in the current list —
// covers the pre-merge 'qa' value (and any other stale value) so templates
// never silently disappear from every tab while a backfill migration is
// still pending in Supabase.
export function normalizeChecklistCategory(value) {
  return value && KNOWN_CATEGORY_VALUES.has(value) ? value : 'store_audit';
}

// Punchlist/Commissary/Warehouse/Head Office checklists are QA-conducted no
// matter how they're configured — their store restrictions only scope which
// location an item belongs to, they don't make it that store's own checklist.
export const QA_ONLY_CATEGORIES = new Set(['punchlist', 'commissary', 'warehouse', 'mayon']);

// Checklists filled in by QA about a store (Ask Audit Type on, or one of the
// QA-only categories above) rather than by the store itself.
export function isQaConductedTemplate(template) {
  return !!template?.requires_audit_type
    || QA_ONLY_CATEGORIES.has(normalizeChecklistCategory(template?.checklist_category));
}

// QA checklists for facilities (commissaries, warehouses, the head office
// building), never for a store's own results.
export const FACILITY_CATEGORIES = new Set(['commissary', 'warehouse', 'mayon']);

// A checklist about a facility or a department rather than a store — it
// has no corporate or franchise owner.
export function isNonStoreTemplate(template) {
  return !!template?.requires_department
    || FACILITY_CATEGORIES.has(normalizeChecklistCategory(template?.checklist_category));
}

// QA audits stay hidden from store users (store managers and store
// accounts) while QA is still testing — only QA, admins and directors see
// them. Covers the Audit Dashboard's QA Audits tab and Conduct Audit →
// History, walkthroughs included. Set to true when QA goes live.
export const QA_AUDITS_VISIBLE_TO_STORES = false;
