import { normalizeChecklistCategory } from '@/lib/checklistCategories';

// Audit Types: which kind of QA visit a submission was. QA checklists offer
// Unannounced / Follow-up / Spot, and Mystery Shopper ones Re-assessment /
// Unannounced, unless the checklist names its own list in
// audit_templates.audit_type_options (set by SQL, not the template editor):
// the commissary checklists and the Mayon Daily Walkthrough use First /
// Second Facility Audit, and a few of them add Walkthrough. The database
// checks the same lists when an audit is submitted.
export const AUDIT_TYPE_LABELS = {
  unannounced: 'Unannounced',
  follow_up: 'Follow-up',
  spot: 'Spot',
  reassessment: 'Re-assessment',
  first_facility: 'First Facility Audit',
  second_facility: 'Second Facility Audit',
  walkthrough: 'Walkthrough',
};

// A Walkthrough isn't graded: one free-text note per checklist section
// (audit_submissions.section_notes) instead of YES / NO / N/A answers, no
// score, and it's left out of every dashboard. The QA Dashboard lists them
// on their own.
export const WALKTHROUGH = 'walkthrough';

const DEFAULT_AUDIT_TYPES = ['unannounced', 'follow_up', 'spot'];
const MYSTERY_SHOPPER_AUDIT_TYPES = ['reassessment', 'unannounced'];

export const auditTypeLabel = (code) => (code ? AUDIT_TYPE_LABELS[code] || code : '');

// The Audit Types a checklist offers, in the order they're listed.
export function auditTypeOptions(template) {
  const own = Array.isArray(template?.audit_type_options)
    ? template.audit_type_options.filter(code => typeof code === 'string' && code)
    : [];
  if (own.length) return own;
  return normalizeChecklistCategory(template?.checklist_category) === 'mystery_shopper'
    ? MYSTERY_SHOPPER_AUDIT_TYPES
    : DEFAULT_AUDIT_TYPES;
}

export const offersWalkthrough = (template) => auditTypeOptions(template).includes(WALKTHROUGH);

export const isWalkthrough = (submission) => submission?.audit_type === WALKTHROUGH;

// "A, B, or C" — for "Please select the Audit Type (…)".
export function listWithOr(items) {
  if (items.length <= 1) return items.join('');
  if (items.length === 2) return `${items[0]} or ${items[1]}`;
  return `${items.slice(0, -1).join(', ')}, or ${items[items.length - 1]}`;
}

const hasText = (value) => String(value || '').trim() !== '';

// A walkthrough's notes in the checklist's section order, leaving out the
// sections it has no note for. A note whose section has since been removed
// from the checklist still shows, at the end.
export function walkthroughNotes(template, submission) {
  const notes = submission?.section_notes || {};
  const sections = template?.sections || [];
  const known = new Set(sections.map(sec => sec.id));
  return [
    ...sections
      .filter(sec => hasText(notes[sec.id]))
      .map(sec => ({ section: sec, note: String(notes[sec.id]) })),
    ...Object.entries(notes)
      .filter(([id, note]) => !known.has(id) && hasText(note))
      .map(([id, note]) => ({ section: { id, title: 'Other notes' }, note: String(note) })),
  ];
}

// How many of a walkthrough's sections have a note.
export const walkthroughNoteCount = (submission) => Object.values(submission?.section_notes || {}).filter(hasText).length;
