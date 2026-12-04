import React, { useState, useEffect, useMemo } from 'react';
import { base44 } from '@/api/base44Client';
import SignaturePad from '@/components/audit/SignaturePad';
import CameraCapture from '@/components/audit/CameraCapture';
import PhotoUploadPreview from '@/components/audit/PhotoUploadPreview';
import PhotoThumb from '@/components/audit/PhotoThumb';
import StoreCombobox from '@/components/audit/StoreCombobox';
import SubmissionDetail, { ScoreBadge, AuditResultBadge } from '@/components/audit/SubmissionDetail';
import { useDraftStorage } from '@/hooks/useAuditDraft';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Loader2, ClipboardList, CheckCircle2, Eye, ChevronLeft, ChevronDown, Trash2, Pencil, Camera, History, ListChecks, FileEdit, Upload, Search } from "lucide-react";
import moment from 'moment';
import { auditBusinessDayKey, formatPHDateTime, formatPHDateShort } from '@/lib/dateUtils';
import { getLocation } from '@/lib/getLocation';
import { compressImage } from '@/lib/compressImage';
import { roundScore, answerCounts, submissionScore, auditResult, itemPoints } from '@/lib/auditScore';
import { SectionLoadingSkeleton } from '@/components/PageState';
import { useToast } from '@/components/ui/use-toast';
import { parseMysteryShopperFile } from '@/lib/excelImport';
import { CHECKLIST_CATEGORIES, normalizeChecklistCategory, isQaConductedTemplate, QA_AUDITS_VISIBLE_TO_STORES } from '@/lib/checklistCategories';
import { WALKTHROUGH, auditTypeLabel, auditTypeOptions, isWalkthrough, listWithOr, walkthroughNoteCount } from '@/lib/auditTypes';

function formatTimeLabel(hhmm) {
  if (!hhmm) return '';
  const [h, m] = hhmm.split(':').map(Number);
  const period = h >= 12 ? 'PM' : 'AM';
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${h12}:${String(m).padStart(2, '0')} ${period}`;
}

function isTemplateAvailableNow(t) {
  if (!t.has_time_restriction || !t.available_from_time || !t.available_to_time) return true;
  const now = moment().utcOffset(8);
  const nowMinutes = now.hours() * 60 + now.minutes();
  const [fh, fm] = t.available_from_time.split(':').map(Number);
  const [th, tm] = t.available_to_time.split(':').map(Number);
  const fromMinutes = fh * 60 + fm;
  const toMinutes = th * 60 + tm;
  if (fromMinutes === toMinutes) return true;
  if (fromMinutes < toMinutes) {
    return nowMinutes >= fromMinutes && nowMinutes <= toMinutes;
  }
  return nowMinutes >= fromMinutes || nowMinutes <= toMinutes;
}

function isCrossMidnightTemplate(t) {
  if (!t.has_time_restriction || !t.available_from_time || !t.available_to_time) return false;
  const [fh, fm] = t.available_from_time.split(':').map(Number);
  const [th, tm] = t.available_to_time.split(':').map(Number);
  return (fh * 60 + fm) > (th * 60 + tm);
}

// Returns the start (moment) of the current daily cycle for a template, based on its availability window.
// For templates without a time restriction, the cycle is simply the calendar day (midnight to midnight).
function getCurrentCycleStart(t) {
  const now = moment().utcOffset(8);
  if (!t.has_time_restriction || !t.available_from_time || !t.available_to_time) {
    return now.clone().startOf('day');
  }
  const nowMinutes = now.hours() * 60 + now.minutes();
  const [fh, fm] = t.available_from_time.split(':').map(Number);
  const [th, tm] = t.available_to_time.split(':').map(Number);
  const fromMinutes = fh * 60 + fm;
  const toMinutes = th * 60 + tm;
  const todayFrom = now.clone().startOf('day').add(fromMinutes, 'minutes');
  if (fromMinutes <= toMinutes) {
    // Same-day window
    return todayFrom;
  }
  // Crosses midnight: if we're past the from-time, the cycle started today; otherwise it started yesterday
  return nowMinutes >= fromMinutes ? todayFrom : todayFrom.clone().subtract(1, 'day');
}

const LOGO_URL = '/assets/figaro-logo.png';

const isHeicUrl = (url = '') => /\.heic($|\?)/i.test(url);

async function fetchImageBase64(url) {
  // HEIC cannot be decoded by jsPDF — skip to avoid crashing the export.
  if (isHeicUrl(url)) return null;
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 10000);
    const resp = await fetch(url, { signal: ctrl.signal });
    clearTimeout(timer);
    if (!resp.ok) return null;
    const blob = await resp.blob();
    return await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onloadend = () => resolve(reader.result);
      reader.onerror = reject;
      reader.readAsDataURL(blob);
    });
  } catch {
    return null;
  }
}

// Store-name search for History and Drafts — `brand` holds "Brand - Store,
// Location", so one match covers all three.
function matchesStoreSearch(sub, query) {
  const term = query.trim().toLowerCase();
  return !term || (sub.brand || '').toLowerCase().includes(term);
}

// Midday Manila time on a picked calendar day, so the saved timestamp
// always lands on that same business day.
const manilaNoon = (day) => moment(day, 'YYYY-MM-DD').utcOffset(8, true).startOf('day').add(12, 'hours').toISOString();

async function persistSignature(value, label) {
  if (!value || !value.startsWith('data:')) return value || '';
  const blob = await (await fetch(value)).blob();
  const file = new File([blob], `${label}_${Date.now()}.png`, { type: 'image/png' });
  const { file_url } = await base44.integrations.Core.UploadFile({ file });
  return file_url;
}

export default function Audit() {
  const [user, setUser] = useState(null);
  const [view, setView] = useState('list'); // 'list' | 'fill' | 'history' | 'detail'
  const [selectedTemplate, setSelectedTemplate] = useState(null);
  const [templateSearch, setTemplateSearch] = useState('');
  const [selectedSubmission, setSelectedSubmission] = useState(null);
  const [historyDateFrom, setHistoryDateFrom] = useState('');
  const [historyDateTo, setHistoryDateTo] = useState('');
  const [historyStoreFilter, setHistoryStoreFilter] = useState('');
  const [historySearch, setHistorySearch] = useState('');
  const [draftSearch, setDraftSearch] = useState('');
  const qc = useQueryClient();

  useEffect(() => {
    base44.auth.me().then(setUser).catch(() => {});
  }, []);

  // Switching between list/fill/history/detail is a conditional render swap,
  // not a route change, so the window keeps whatever scroll position the
  // previous view was left at (e.g. scrolled partway down the template
  // list) — reset to top whenever the view changes so a freshly opened
  // checklist always starts at its own top.
  useEffect(() => {
    window.scrollTo({ top: 0, behavior: 'auto' });
  }, [view]);

  const isAdmin = user?.user_type === 'admin';
  // Department Heads of QA can delete a finalized submission from History
  // (but not edit it — that stays admin-only).
  const isQaDeptHead = user?.user_type === 'department_head' && user?.department_name === 'Quality Assurance';
  // Effective stores: store managers aggregate across all assigned stores; others use their single store
  const effectiveStores = isAdmin
    ? []
    : user?.user_type === 'store_manager'
      ? (user.assigned_stores || [])
      : (user?.store_name ? [user.store_name] : []);

  const { data: allTemplates = [], isLoading: loadingTemplates } = useQuery({
    queryKey: ['audit-templates-active'],
    queryFn: () => base44.entities.AuditTemplate.filter({ is_active: true }, '-created_date', 100),
    enabled: !!user,
  });

  // Admins see all templates
  // Templates with store_restrictions (or legacy store_name): only users from those stores can see them
  // Templates with no restrictions: visible to all QA users
  // Templates marked "Ask Audit Type" are QA-conducted audits by design (an
  // outside officer visiting a store, not the store filling something out
  // about itself) — those stay QA-department/admin-only even when store
  // restrictions are set for brand/store scoping convenience.
  //
  // Punchlist/Commissary/Warehouse/Head Office checklists are QA-only the
  // same way, regardless of requires_audit_type: these are restricted to
  // specific stores/facilities for SCOPING (which location a punchlist item
  // belongs to), not to grant that location's own regular staff visibility
  // — without this, a store whose name happens to match one of those
  // restrictions would otherwise see it in their own Conduct Audit list.
  const templates = isAdmin
    ? allTemplates
    : allTemplates.filter(t => {
        if (isQaConductedTemplate(t)) {
          return user?.department_name === 'Quality Assurance';
        }

        const restrictions = t.store_restrictions?.length > 0
          ? t.store_restrictions
          : t.store_name ? [{ store_name: t.store_name }] : [];

        if (restrictions.length > 0) {
          // Store-restricted: user's store must match at least one restriction (any assigned store for store managers)
          return restrictions.some(r => effectiveStores.includes(r.store_name));
        } else {
          // No restriction: only visible to QA department or admin users
          return user?.department_name === 'Quality Assurance';
        }
      });

  const { data: brands = [] } = useQuery({
    queryKey: ['brands-active'],
    queryFn: () => base44.entities.Brand.filter({ is_active: true }, 'brand_name', 200),
    enabled: !!user,
  });

  const { data: stores = [] } = useQuery({
    // Every kind of store (facilities too) — its own key, since
    // ['stores-active'] holds store-kind ones only.
    queryKey: ['stores-active', 'any-kind'],
    queryFn: () => base44.entities.Store.filter({ is_active: true }, 'store_name', 2000),
    enabled: !!user,
  });

  // Only needed by templates with requires_department (e.g. the 5S
  // Housekeeping checklist) — a flat dropdown instead of the brand/store
  // picker, since a department audit has no brand and no fixed location.
  const { data: departments = [] } = useQuery({
    queryKey: ['departments-active'],
    queryFn: () => base44.entities.Department.filter({ is_active: true }, 'name', 200),
    enabled: !!user,
  });

  // Scoped server-side by role instead of fetching the newest 200 rows across
  // the ENTIRE table and filtering client-side — that unscoped shape forced
  // Postgres to walk the whole table checking row-level security for every
  // row until it found 200 this particular user could see, which got slower
  // (and eventually timed out) as audit_submissions grew.
  const { data: allSubmissions = [], isLoading: loadingSubmissions } = useQuery({
    queryKey: ['audit-submissions', isAdmin, effectiveStores.join(','), user?.email],
    queryFn: () => {
      if (isAdmin) return base44.entities.AuditSubmission.list('-created_date', 200);
      if (effectiveStores.length > 0) return base44.audit.listSubmissions({ stores: effectiveStores, maxRows: 200 });
      return base44.entities.AuditSubmission.filter({ submitted_by_email: user.email }, '-created_date', 200);
    },
    enabled: !!user,
  });

  // Admins see all submissions
  // Anyone tied to a store (store managers across all assigned stores, or a
  // regular store-locked user for their one store) sees every submission
  // for that store — including audits QA conducted on it, not just ones
  // they personally submitted. This matches what the server-side fetch
  // above already scopes by (effectiveStores.length > 0), which previously
  // only this client-side filter failed to mirror for plain store users.
  // Everyone else (QA officers, department heads, etc. with no fixed
  // store) only sees their own submissions.
  const submissions = (isAdmin
    ? allSubmissions
    : effectiveStores.length > 0
      ? allSubmissions.filter(sub => effectiveStores.some(name => sub.brand?.includes(name)))
      : allSubmissions.filter(sub => sub.submitted_by_email === user?.email)
  ).filter(sub => !sub.is_draft);

  // History tab: the newest-200 batch above can't reliably cover an
  // arbitrary picked date range once daily volume grows past 200 (an admin's
  // company-wide feed fills up with just today long before older days show
  // up) — so once both ends of the range are picked, fetch that date window
  // directly from the server instead of filtering the small recent batch.
  const historyRangeSelected = view === 'history' && !!historyDateFrom && !!historyDateTo;
  // QA's audits on a store stay out of that store's History until QA goes
  // live (QA_AUDITS_VISIBLE_TO_STORES). Told apart by checklist, inactive
  // ones included.
  const hideQaAudits = !QA_AUDITS_VISIBLE_TO_STORES && !isAdmin
    && user?.department_name !== 'Quality Assurance' && effectiveStores.length > 0;
  const { data: templateKinds, isPending: loadingTemplateKinds } = useQuery({
    queryKey: ['audit-template-kinds'],
    queryFn: () => base44.audit.listTemplateKinds(),
    enabled: hideQaAudits && historyRangeSelected,
  });
  const qaTemplateIds = useMemo(
    () => new Set((templateKinds || []).filter(isQaConductedTemplate).map(t => t.id)),
    [templateKinds]
  );
  const { data: historySubmissions = [], isLoading: loadingHistorySubmissions } = useQuery({
    queryKey: ['audit-submissions-history', isAdmin, effectiveStores.join(','), user?.email, historyDateFrom, historyDateTo],
    queryFn: () => {
      if (isAdmin) return base44.audit.listSubmissions({ dateFrom: historyDateFrom, dateTo: historyDateTo, maxRows: 5000 });
      if (effectiveStores.length > 0) return base44.audit.listSubmissions({ dateFrom: historyDateFrom, dateTo: historyDateTo, stores: effectiveStores, maxRows: 5000 });
      return base44.entities.AuditSubmission.filter({ submitted_by_email: user.email }, '-created_date', 1000);
    },
    enabled: historyRangeSelected,
  });
  const historySubmissionsScoped = (isAdmin
    ? historySubmissions
    : effectiveStores.length > 0
      ? historySubmissions.filter(sub => effectiveStores.some(name => sub.brand?.includes(name)))
      : historySubmissions.filter(sub => sub.submitted_by_email === user?.email)
  ).filter(sub => !sub.is_draft && !(hideQaAudits && qaTemplateIds.has(sub.template_id)));

  // Everyone resumes only their own drafts. QA members (and admins) can
  // also open the rest of the team's drafts, view-only — the read policy
  // already lets the QA department see every audit, drafts included.
  const canViewTeamDrafts = isAdmin || user?.department_name === 'Quality Assurance';
  const { data: drafts = [], isLoading: loadingDrafts } = useQuery({
    queryKey: ['audit-submission-drafts', user?.email, canViewTeamDrafts],
    queryFn: () => base44.entities.AuditSubmission.filter(
      canViewTeamDrafts ? { is_draft: true } : { submitted_by_email: user.email, is_draft: true },
      '-updated_date',
      canViewTeamDrafts ? 200 : 100
    ),
    enabled: !!user,
  });
  const myDrafts = drafts.filter(sub => sub.submitted_by_email === user?.email && matchesStoreSearch(sub, draftSearch));
  const teamDrafts = drafts.filter(sub => sub.submitted_by_email !== user?.email && matchesStoreSearch(sub, draftSearch));
  const myDraftCount = drafts.filter(sub => sub.submitted_by_email === user?.email).length;

  const templatesById = useMemo(() => Object.fromEntries(allTemplates.map(t => [t.id, t])), [allTemplates]);
  const isMysteryShopperSubmission = (sub) => (
    normalizeChecklistCategory(templatesById[sub.template_id]?.checklist_category) === 'mystery_shopper'
  );

  const deleteMutation = useMutation({
    mutationFn: (id) => base44.entities.AuditSubmission.delete(id),
    onSuccess: () => { qc.invalidateQueries(['audit-submissions']); qc.invalidateQueries(['audit-submissions-history']); qc.invalidateQueries(['audit-submission-drafts']); },
  });

  // For store-locked users, a template is "done for today" if their store already has a submission
  // within the current availability cycle — one checklist per store per day.
  const isDoneForCycle = (t) => {
    if (effectiveStores.length === 0) return false;
    // Overnight checklists (e.g. Closing, 9pm–5am): only count a prior
    // submission as satisfying "today" while we're still inside that
    // window (including its after-midnight tail). Outside the window —
    // e.g. mid-afternoon, before tonight's window has even opened — last
    // night's completed submission shouldn't make tonight's cycle look done.
    if (isCrossMidnightTemplate(t) && !isTemplateAvailableNow(t)) return false;
    const cycleStart = getCurrentCycleStart(t);
    // A template is "done for today" only when every store the user manages has submitted within the current cycle
    return effectiveStores.every(storeName =>
      allSubmissions.some(s => {
        if (s.template_id !== t.id || !s.brand?.includes(storeName)) return false;
        // Entity timestamps come back without a trailing "Z", which gets misread as local time — force UTC parsing.
        const created = /Z$|[+-]\d{2}:?\d{2}$/.test(s.created_date) ? s.created_date : s.created_date + 'Z';
        return moment(created).isSameOrAfter(cycleStart);
      })
    );
  };

  const startAudit = (template) => {
    if (!isTemplateAvailableNow(template) || isDoneForCycle(template)) return;
    setSelectedTemplate(template);
    setView('fill');
  };

  // Mystery Shopper-style templates: the shopper never gets a system
  // login, so instead of clicking through every item, whoever transcribes
  // their already-completed report can upload it here — it's parsed into
  // the same answers shape and pre-fills the normal fill form below, which
  // still has to be reviewed and submitted like any other audit. One
  // global "Import" entry point (beside Drafts/History) rather than a
  // button on every template card — pick the checklist first, then upload.
  const [showImportPicker, setShowImportPicker] = useState(false);
  const [importingTemplate, setImportingTemplate] = useState(null);
  const [pendingImport, setPendingImport] = useState(null);
  const [importError, setImportError] = useState('');
  const importFileInputRef = React.useRef(null);
  const importableTemplates = useMemo(() => templates.filter(t => t.supports_excel_import), [templates]);

  // Conduct Audit groups checklists into top-level category tabs (QA,
  // Mystery Shopper, Store Audit, Store Punchlist, Commissary, Warehouse,
  // Mayon) instead of one long searchable list — only tabs that actually
  // have a visible template show up, since a store-locked user may only
  // ever see 'store_audit' templates.
  const [categoryTab, setCategoryTab] = useState('store_audit');
  const categoriesPresent = useMemo(() => {
    const present = new Set(templates.map(t => normalizeChecklistCategory(t.checklist_category)));
    return CHECKLIST_CATEGORIES.filter(c => present.has(c.value));
  }, [templates]);
  useEffect(() => {
    if (categoriesPresent.length === 0) return;
    if (!categoriesPresent.some(c => c.value === categoryTab)) {
      setCategoryTab(categoriesPresent[0].value);
    }
  }, [categoriesPresent, categoryTab]);

  const categoryTemplates = useMemo(
    () => templates.filter(t => normalizeChecklistCategory(t.checklist_category) === categoryTab),
    [templates, categoryTab]
  );
  const searchedTemplates = useMemo(() => {
    const q = templateSearch.trim().toLowerCase();
    if (!q) return categoryTemplates;
    return categoryTemplates.filter(t => t.title.toLowerCase().includes(q));
  }, [categoryTemplates, templateSearch]);

  const pickImportTemplate = (template) => {
    if (!isTemplateAvailableNow(template) || isDoneForCycle(template)) return;
    setImportError('');
    setImportingTemplate(template);
    setShowImportPicker(false);
    importFileInputRef.current?.click();
  };

  const handleImportFileChange = async (e) => {
    const file = e.target.files?.[0];
    const template = importingTemplate;
    e.target.value = ''; // allow re-selecting the same file name later
    setImportingTemplate(null); // always clear, even if the file dialog was cancelled or nothing was picked
    if (!file || !template) return;
    try {
      const result = await parseMysteryShopperFile(file, template);
      if (result.matchedCount === 0) {
        setImportError(`Couldn't match any items in "${file.name}" against this checklist — check it's the right file, then try again.`);
        return;
      }
      setPendingImport(result);
      setSelectedTemplate(template);
      setView('fill');
    } catch (err) {
      setImportError(`Couldn't read "${file.name}": ${err?.message || 'unknown error'}`);
    }
  };

  const viewSubmission = (sub) => {
    setSelectedSubmission(sub);
    setView('detail');
  };

  const editSubmission = (e, sub) => {
    e.stopPropagation();
    setSelectedSubmission(sub);
    setSelectedTemplate(templates.find(t => t.id === sub.template_id) || { id: sub.template_id, title: sub.template_title, sections: [] });
    setView('edit');
  };

  // Resuming a draft reuses the exact same edit-form plumbing as admin-edit
  // — AuditFillForm branches internally on existingSubmission.is_draft to
  // decide whether Save-as-Draft stays available and whether finalizing
  // should run ticket generation.
  const resumeDraft = (sub) => {
    setSelectedSubmission(sub);
    setSelectedTemplate(templates.find(t => t.id === sub.template_id) || { id: sub.template_id, title: sub.template_title, sections: [] });
    setView('edit');
  };

  const discardDraft = (e, id) => {
    e.stopPropagation();
    if (confirm('Discard this draft? This cannot be undone.')) deleteMutation.mutate(id);
  };

  const deleteSubmission = (e, id) => {
    e.stopPropagation();
    if (confirm('Delete this audit submission?')) deleteMutation.mutate(id);
  };

  if (!user) return <div className="flex justify-center items-center min-h-screen"><Loader2 className="w-8 h-8 animate-spin text-[#1fd655]" /></div>;

  const titleMap = { list: 'Audit', history: 'Audit History', drafts: canViewTeamDrafts ? 'Drafts' : 'My Drafts', fill: selectedTemplate?.title, edit: selectedSubmission?.template_title, detail: selectedSubmission?.template_title };
  // Resuming a draft and admin-editing a finalized submission share the same
  // 'edit' view (and viewing a teammate's draft shares 'detail' with History)
  // — Back/Cancel should return to wherever that session came from (Drafts
  // vs History) rather than always History.
  const cameFromDrafts = (view === 'edit' || view === 'detail') && !!selectedSubmission?.is_draft;

  return (
    <div className="app-page app-page-narrow">
      {/* Header */}
      <div className="app-page-header">
        <div>
          {view !== 'list' && view !== 'history' && view !== 'drafts' && (
            <Button variant="ghost" size="sm" className="mb-2 -ml-2 gap-1 text-slate-500" onClick={() => {
              // Only a form being filled in has progress to lose — viewing a
              // submission or a teammate's draft doesn't.
              if (view !== 'detail' && !window.confirm('Leave this audit? Your current progress is saved automatically as a draft.')) return;
              setView(view === 'fill' ? 'list' : cameFromDrafts ? 'drafts' : 'history');
            }}>
              <ChevronLeft className="w-4 h-4" /> Back
            </Button>
          )}
          {(view === 'history' || view === 'drafts') && (
            <Button variant="ghost" size="sm" className="mb-2 -ml-2 gap-1 text-slate-500" onClick={() => setView('list')}>
              <ChevronLeft className="w-4 h-4" /> Back
            </Button>
          )}
          <p className="app-page-eyebrow">Quality assurance</p>
          <h1 className="app-page-heading">{titleMap[view] || 'Audit'}</h1>
          {view === 'list' && <p className="app-page-description">Select a checklist to start an audit.</p>}
        </div>
        {view === 'list' && (
          <div className="flex items-center gap-2">
            {importableTemplates.length > 0 && (
              <Button variant="outline" onClick={() => setShowImportPicker(true)} className="gap-2">
                <Upload className="w-4 h-4" /> Import
              </Button>
            )}
            <Button variant="outline" onClick={() => setView('drafts')} className="gap-2">
              <FileEdit className="w-4 h-4" /> Drafts{myDraftCount > 0 ? ` (${myDraftCount})` : ''}
            </Button>
            <Button variant="outline" onClick={() => setView('history')} className="gap-2">
              <Eye className="w-4 h-4" /> History
            </Button>
          </div>
        )}
      </div>

      {/* TEMPLATE LIST */}
      <input
        type="file"
        accept=".xlsx"
        ref={importFileInputRef}
        onChange={handleImportFileChange}
        className="hidden"
      />
      <Dialog open={showImportPicker} onOpenChange={setShowImportPicker}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Which checklist is this for?</DialogTitle>
          </DialogHeader>
          <div className="space-y-2 max-h-80 overflow-y-auto">
            {importableTemplates.map(t => {
              const doneForCycle = isDoneForCycle(t);
              const templateAvailable = isTemplateAvailableNow(t) && !doneForCycle;
              return (
                <button
                  key={t.id}
                  type="button"
                  disabled={!templateAvailable}
                  onClick={() => pickImportTemplate(t)}
                  className={`w-full text-left rounded-lg border-2 p-3 transition-colors ${templateAvailable ? 'border-slate-200 hover:border-[#1fd655]/50 hover:bg-slate-50' : 'border-slate-100 opacity-50 cursor-not-allowed'}`}
                >
                  <p className="font-semibold text-slate-900">{t.title}</p>
                  {doneForCycle && <p className="text-xs text-green-600 mt-0.5">Done for today</p>}
                </button>
              );
            })}
          </div>
        </DialogContent>
      </Dialog>
      {view === 'list' && importError && (
        <Card className="border-2 border-red-200 bg-red-50">
          <CardContent className="p-4 flex items-start justify-between gap-3">
            <p className="text-sm text-red-700">{importError}</p>
            <Button variant="ghost" size="sm" onClick={() => setImportError('')} className="text-red-600 hover:text-red-700 flex-shrink-0">Dismiss</Button>
          </CardContent>
        </Card>
      )}
      {view === 'list' && (
        loadingTemplates ? (
          <SectionLoadingSkeleton rows={4} label="Loading audit checklists" />
        ) : templates.length === 0 ? (
          <Card className="border-2 border-dashed border-slate-200">
            <CardContent className="py-16 text-center">
              <ClipboardList className="w-12 h-12 text-slate-300 mx-auto mb-3" />
              <p className="text-slate-400 font-medium">
                {isAdmin ? 'No audit templates available yet.' : 'No audit templates assigned to you yet.'}
              </p>
              {!isAdmin && <p className="text-slate-400 text-sm mt-1">Please contact your admin to assign an audit form.</p>}
            </CardContent>
          </Card>
        ) : (
          <>
            {categoriesPresent.length > 1 && (
              <Tabs value={categoryTab} onValueChange={setCategoryTab} className="mb-4">
                <div className="overflow-x-auto">
                  <TabsList className="flex h-auto w-max gap-1 rounded-xl border border-slate-200 bg-white p-1 shadow-sm">
                    {categoriesPresent.map(c => (
                      <TabsTrigger
                        key={c.value}
                        value={c.value}
                        className="rounded-lg px-4 h-9 text-slate-600 transition-all hover:text-slate-900 data-[state=active]:bg-[#1fd655] data-[state=active]:text-slate-900 data-[state=active]:font-bold data-[state=active]:shadow-sm"
                      >
                        {c.label}
                      </TabsTrigger>
                    ))}
                  </TabsList>
                </div>
              </Tabs>
            )}
            <div className="relative mb-4">
              <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={templateSearch}
                onChange={e => setTemplateSearch(e.target.value)}
                placeholder="Search checklists..."
                className="w-full border border-slate-300 rounded-lg pl-9 pr-3 py-2 text-sm text-slate-700 focus:outline-none focus:border-[#1fd655]"
              />
            </div>
            {searchedTemplates.length === 0 ? (
              <Card className="border-2 border-dashed border-slate-200">
                <CardContent className="py-12 text-center">
                  <Search className="w-10 h-10 text-slate-300 mx-auto mb-2" />
                  <p className="text-slate-400 font-medium">
                    {templateSearch ? `No checklists match "${templateSearch}"` : 'No checklists in this category yet.'}
                  </p>
                </CardContent>
              </Card>
            ) : (
            <div className="grid sm:grid-cols-2 gap-4">
            {searchedTemplates.map(t => {
              const doneForCycle = isDoneForCycle(t);
              const available = isTemplateAvailableNow(t) && !doneForCycle;
              return (
                <Card
                  key={t.id}
                  className={`border-2 border-slate-200 shadow-sm transition-all ${available ? 'hover:shadow-md hover:border-[#1fd655]/50 cursor-pointer' : 'opacity-60 cursor-not-allowed'}`}
                  onClick={() => startAudit(t)}
                >
                  <CardContent className="p-5 flex items-center gap-4">
                    <div className="w-12 h-12 rounded-xl bg-[#1fd655]/10 flex items-center justify-center flex-shrink-0">
                      <ClipboardList className="w-6 h-6 text-[#1fd655]" />
                    </div>
                    <div className="flex-1 min-w-0">
                      <p className="font-bold text-slate-900">{t.title}</p>
                      {t.description && <p className="text-xs text-slate-500 mt-0.5">{t.description}</p>}
                      <p className="text-xs text-slate-400 mt-1">
                        {t.sections?.length || 0} sections · {t.sections?.reduce((s, sec) => s + (sec.items?.length || 0), 0)} items
                      </p>
                      {doneForCycle ? (
                        <p className="text-xs mt-1 font-medium text-green-600 flex items-center gap-1">
                          <CheckCircle2 className="w-3.5 h-3.5" /> Done for today
                        </p>
                      ) : t.has_time_restriction && t.available_from_time && t.available_to_time && (
                        <p className={`text-xs mt-1 font-medium ${available ? 'text-amber-600' : 'text-red-500'}`}>
                          ⏰ {formatTimeLabel(t.available_from_time)} – {formatTimeLabel(t.available_to_time)}{t.available_to_time < t.available_from_time ? ' (next day)' : ''}
                        </p>
                      )}
                    </div>
                    <Button size="sm" disabled={!available} className="bg-[#1fd655] hover:bg-[#1bc14c] text-slate-900 font-semibold flex-shrink-0 disabled:opacity-100 disabled:bg-slate-200 disabled:!text-black">
                      {doneForCycle ? 'Done' : available ? 'Start' : 'Unavailable'}
                    </Button>
                  </CardContent>
                </Card>
              );
            })}
            </div>
            )}
          </>
        )
      )}

      {/* HISTORY */}
      {view === 'history' && (
        <>
          {/* Date range + store filter */}
          <div className="flex items-center gap-2 flex-wrap">
            <span className="text-sm font-semibold text-slate-600">Date Range:</span>
            <input
              type="date"
              value={historyDateFrom}
              onChange={e => setHistoryDateFrom(e.target.value)}
              className="border border-slate-300 rounded-md px-2 py-1.5 text-sm text-slate-700 focus:outline-none focus:border-[#1fd655]"
            />
            <span className="text-slate-400 text-sm">–</span>
            <input
              type="date"
              value={historyDateTo}
              onChange={e => setHistoryDateTo(e.target.value)}
              className="border border-slate-300 rounded-md px-2 py-1.5 text-sm text-slate-700 focus:outline-none focus:border-[#1fd655]"
            />
            {effectiveStores.length > 1 && (
              <>
                <span className="text-sm font-semibold text-slate-600 ml-2">Store:</span>
                <Select value={historyStoreFilter} onValueChange={setHistoryStoreFilter}>
                  <SelectTrigger className="w-48 h-8 text-sm">
                    <SelectValue placeholder="All stores" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value={null}>All stores</SelectItem>
                    {effectiveStores.map(name => (
                      <SelectItem key={name} value={name}>{name}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </>
            )}
            <div className="relative w-full sm:ml-auto sm:w-64">
              <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={historySearch}
                onChange={e => setHistorySearch(e.target.value)}
                placeholder="Search store name..."
                className="w-full border border-slate-300 rounded-md pl-9 pr-3 py-1.5 text-sm text-slate-700 focus:outline-none focus:border-[#1fd655]"
              />
            </div>
          </div>

          {!historyDateFrom || !historyDateTo ? (
            <Card className="border-2 border-dashed border-slate-200">
              <CardContent className="py-16 text-center">
                <p className="text-slate-400">Please select a date range to view audit history.</p>
              </CardContent>
            </Card>
          ) : loadingHistorySubmissions || (hideQaAudits && loadingTemplateKinds) ? (
          <SectionLoadingSkeleton rows={4} label="Loading audit history" />
        ) : (() => {
            const filtered = historySubmissionsScoped.filter(sub => {
              const businessDay = auditBusinessDayKey(sub);
              const inRange = businessDay >= historyDateFrom && businessDay <= historyDateTo;
              const matchesStore = !historyStoreFilter || (sub.brand || '').includes(historyStoreFilter);
              return inRange && matchesStore && matchesStoreSearch(sub, historySearch);
            });
            return filtered.length === 0 ? (
              <Card className="border-2 border-dashed border-slate-200">
                <CardContent className="py-16 text-center">
                  <p className="text-slate-400">
                    {historySearch.trim()
                      ? `No audits for "${historySearch.trim()}" in the selected date range.`
                      : 'No audit submissions found for the selected date range.'}
                  </p>
                </CardContent>
              </Card>
            ) : (
          <div className="space-y-3">
            {filtered.map(sub => {
              const counts = answerCounts(sub);
              return (
              <Card key={sub.id} className="border-2 border-slate-200 shadow-sm hover:shadow-md transition-all cursor-pointer" onClick={() => viewSubmission(sub)}>
                <CardContent className="p-4 flex items-center gap-4">
                  <div className="flex-1 min-w-0">
                    <p className="font-semibold text-slate-900">{sub.template_title}</p>
                    <p className="text-xs text-slate-500">
                      {sub.brand && <span className="mr-2">📍 {sub.brand}</span>}
                      By {sub.submitted_by_name || sub.submitted_by_email} · {isMysteryShopperSubmission(sub)
                        ? `Conducted ${formatPHDateShort(sub.submission_date || sub.created_date)}`
                        : formatPHDateTime(sub.submission_date || sub.created_date)}
                    </p>
                  </div>
                  {isWalkthrough(sub) ? (
                    <Badge className="bg-slate-100 text-slate-700 border-0 font-bold">Walkthrough</Badge>
                  ) : (
                    <>
                      <ScoreBadge score={sub.score} />
                      <div className="text-xs text-slate-400 text-right hidden sm:block">
                        <p className="text-green-600 font-semibold">✓ {counts.yes} YES</p>
                        <p className="text-red-500 font-semibold">✗ {counts.no} NO</p>
                        <p className="text-slate-400">— {counts.na} N/A</p>
                      </div>
                    </>
                  )}
                  {(isAdmin || isQaDeptHead) && (
                    <div className="flex items-center gap-1 flex-shrink-0" onClick={e => e.stopPropagation()}>
                      {isAdmin && (
                        <Button variant="ghost" size="icon" className="h-8 w-8 text-slate-500 hover:text-blue-600" onClick={(e) => editSubmission(e, sub)}>
                          <Pencil className="w-4 h-4" />
                        </Button>
                      )}
                      <Button variant="ghost" size="icon" className="h-8 w-8 text-slate-500 hover:text-red-600" onClick={(e) => deleteSubmission(e, sub.id)}>
                        <Trash2 className="w-4 h-4" />
                      </Button>
                    </div>
                  )}
                </CardContent>
              </Card>
              );
            })}
          </div>
            );
          })()}
        </>
      )}

      {/* DRAFTS */}
      {view === 'drafts' && (
        loadingDrafts ? (
          <SectionLoadingSkeleton rows={3} label="Loading drafts" />
        ) : drafts.length === 0 ? (
          <Card className="border-2 border-dashed border-slate-200">
            <CardContent className="py-16 text-center">
              <FileEdit className="w-12 h-12 text-slate-300 mx-auto mb-3" />
              <p className="text-slate-400">No saved drafts. Progress you save mid-checklist shows up here.</p>
            </CardContent>
          </Card>
        ) : (
          <div className="space-y-6">
            <div className="relative">
              <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={draftSearch}
                onChange={e => setDraftSearch(e.target.value)}
                placeholder="Search store name..."
                className="w-full border border-slate-300 rounded-lg pl-9 pr-3 py-2 text-sm text-slate-700 focus:outline-none focus:border-[#1fd655]"
              />
            </div>
            {myDrafts.length === 0 && teamDrafts.length === 0 && (
              <Card className="border-2 border-dashed border-slate-200">
                <CardContent className="py-12 text-center">
                  <p className="text-slate-400">No drafts for "{draftSearch.trim()}".</p>
                </CardContent>
              </Card>
            )}
            {[
              { key: 'mine', title: 'My Drafts', rows: myDrafts },
              { key: 'team', title: "Other QA Members' Drafts", rows: teamDrafts },
            ].filter(group => group.rows.length > 0).map(group => (
              <div key={group.key} className="space-y-3">
                {canViewTeamDrafts && (
                  <p className="text-xs font-bold uppercase tracking-wide text-slate-500">
                    {group.title} ({group.rows.length})
                  </p>
                )}
                {group.rows.map(sub => {
                  // Only the owner can resume (or discard) a draft — anyone
                  // else on the team opens it read-only.
                  const isMine = group.key === 'mine';
                  const counts = answerCounts(sub);
                  return (
                    <Card key={sub.id} className="border-2 border-slate-200 shadow-sm hover:shadow-md transition-all cursor-pointer" onClick={() => (isMine ? resumeDraft(sub) : viewSubmission(sub))}>
                      <CardContent className="p-4 flex items-center gap-4">
                        {/* Store first, then the checklist — drafts are found by store. */}
                        <div className="flex-1 min-w-0">
                          <p className="font-semibold text-slate-900">📍 {sub.brand || 'No store selected'}</p>
                          <p className="text-xs text-slate-500">
                            <span className="font-medium text-slate-600">{sub.template_title}</span>
                            {!isMine && <> · By {sub.submitted_by_name || sub.submitted_by_email}</>}
                            {' · '}Last saved {formatPHDateTime(sub.updated_date || sub.created_date)}
                          </p>
                        </div>
                        <div className="flex items-center gap-2 flex-shrink-0">
                          {counts.yes + counts.no > 0 && (
                            <>
                              <ScoreBadge score={submissionScore(sub)} />
                              <AuditResultBadge result={auditResult(submissionScore(sub), templatesById[sub.template_id])} />
                              <span className="text-xs font-semibold text-red-600 bg-red-50 border border-red-200 rounded-full px-2.5 py-1">
                                {counts.no} NCF
                              </span>
                            </>
                          )}
                          <span className="text-xs font-semibold text-amber-600 bg-amber-50 border border-amber-200 rounded-full px-2.5 py-1">
                            {isWalkthrough(sub)
                              ? `Walkthrough · ${walkthroughNoteCount(sub)} note${walkthroughNoteCount(sub) === 1 ? '' : 's'}`
                              : `${Object.keys(sub.answers || {}).length} answered`}
                          </span>
                        </div>
                        <div className="flex items-center gap-1 flex-shrink-0" onClick={e => e.stopPropagation()}>
                          {isMine ? (
                            <>
                              {/* View opens the detailed/summary report; Resume continues filling it in. */}
                              <Button variant="ghost" size="sm" className="gap-1.5 text-slate-600 hover:text-[#1fd655]" onClick={() => viewSubmission(sub)}>
                                <Eye className="w-4 h-4" /> View
                              </Button>
                              <Button variant="ghost" size="sm" className="gap-1.5 text-slate-600 hover:text-[#1fd655]" onClick={() => resumeDraft(sub)}>
                                <Pencil className="w-4 h-4" /> Resume
                              </Button>
                              <Button variant="ghost" size="icon" className="h-8 w-8 text-slate-500 hover:text-red-600" onClick={(e) => discardDraft(e, sub.id)}>
                                <Trash2 className="w-4 h-4" />
                              </Button>
                            </>
                          ) : (
                            <Button variant="ghost" size="sm" className="gap-1.5 text-slate-600 hover:text-[#1fd655]" onClick={() => viewSubmission(sub)}>
                              <Eye className="w-4 h-4" /> View
                            </Button>
                          )}
                        </div>
                      </CardContent>
                    </Card>
                  );
                })}
              </div>
            ))}
          </div>
        )
      )}

      {/* FILL FORM (new) */}
      {view === 'fill' && selectedTemplate && (
        <AuditFillForm
          template={selectedTemplate}
          user={user}
          brands={brands}
          stores={stores}
          departments={departments}
          initialImport={pendingImport}
          onDone={() => { setPendingImport(null); qc.invalidateQueries(['audit-submissions']); qc.invalidateQueries(['audit-submissions-history']); qc.invalidateQueries(['audit-submissions-all']); qc.invalidateQueries(['audit-submission-drafts']); setView('history'); }}
          onCancel={() => { setPendingImport(null); setView('list'); }}
          onDraftSaved={() => { setPendingImport(null); qc.invalidateQueries(['audit-submission-drafts']); setView('drafts'); }}
        />
      )}

      {/* EDIT FORM (existing submission, or a draft being resumed) */}
      {view === 'edit' && selectedSubmission && selectedTemplate && (
        <AuditFillForm
          template={selectedTemplate}
          user={user}
          brands={brands}
          stores={stores}
          departments={departments}
          existingSubmission={selectedSubmission}
          onDone={() => {
            // Finalizing turns a draft into a real history entry either way,
            // so this always lands on History regardless of where it was
            // opened from — only Cancel needs to go back to Drafts.
            qc.invalidateQueries(['audit-submissions']);
            qc.invalidateQueries(['audit-submissions-history']);
            qc.invalidateQueries(['audit-submissions-all']);
            qc.invalidateQueries(['audit-submission-drafts']);
            setView('history');
          }}
          onCancel={() => setView(cameFromDrafts ? 'drafts' : 'history')}
          onDraftSaved={() => { qc.invalidateQueries(['audit-submission-drafts']); setView('drafts'); }}
        />
      )}

      {/* SUBMISSION DETAIL */}
      {view === 'detail' && selectedSubmission && (
        // allTemplates, not the role-filtered `templates` — that list only
        // decides which checklists this user can START (Conduct Audit), and
        // correctly excludes QA-only templates for store users. A store
        // user can now view a QA-conducted submission on their own store
        // (see the History scoping above), but still needs that template's
        // sections to render it — the "can view" and "can start" checks are
        // separate concerns and shouldn't share this one filtered list.
        <SubmissionDetail submission={selectedSubmission} templates={allTemplates} user={user} />
      )}
    </div>
  );
}

function AuditFillForm({ template, user, brands, stores, departments = [], existingSubmission, initialImport, onDone, onCancel, onDraftSaved }) {
  // Save-to-draft only applies to QA checklists (the ones that ask for an
  // Audit Type) — the daily operational checklists are meant to be quick
  // and one-shot, so they don't get a draft option.
  const isDraftEligible = !!template.requires_audit_type;
  // QA-conducted checklists (Ask Audit Type on) don't record location or
  // time on photos — no GPS requirement, no timestamp/location stamp burned
  // into the picture, and no submitter location saved with the submission.
  const isQaChecklist = !!template.requires_audit_type;
  // QA audits routinely need far more Deviations/Updates photos than a
  // daily store checklist (a single report can run 30+ deviations and 100+
  // updates); store checklists keep the original cap.
  const photoSectionLimit = isQaChecklist ? 300 : 10;
  const isMysteryShopper = template.checklist_category === 'mystery_shopper';
  const [savingDraft, setSavingDraft] = useState(false);
  const { toast } = useToast();
  const isStoreManager = user?.user_type === 'store_manager';
  const assignedStoreNames = new Set(
    (isStoreManager && Array.isArray(user?.assigned_stores) ? user.assigned_stores : [])
      .map(name => String(name).trim().toLowerCase())
  );
  const templateRestrictions = template?.store_restrictions?.length > 0
    ? template.store_restrictions
    : template?.store_name ? [{ store_name: template.store_name }] : [];
  const restrictedStoreNames = new Set(
    templateRestrictions.map(restriction => String(restriction.store_name || '').trim().toLowerCase())
  );

  // When every one of a template's restricted stores belongs to the same
  // single brand, the brand is implied by the template itself — no need to
  // make whoever's conducting the audit pick it again, they only pick the
  // store. This applies to any role, not just store managers.
  const templateRestrictedBrandIds = new Set(
    templateRestrictions.map(restriction => restriction.brand_id).filter(Boolean)
  );
  const isSingleBrandTemplate = templateRestrictedBrandIds.size === 1;
  const lockedTemplateBrandId = isSingleBrandTemplate ? [...templateRestrictedBrandIds][0] : null;

  // Store managers may only audit stores assigned to their account. When the
  // template has store restrictions, use the intersection of both scopes.
  // Other roles retain the existing unrestricted selector behavior, except
  // when the template itself is scoped to one brand only (see above).
  const selectableStores = isStoreManager
    ? stores.filter(store => {
        const normalizedName = String(store.store_name || '').trim().toLowerCase();
        return assignedStoreNames.has(normalizedName)
          && (restrictedStoreNames.size === 0 || restrictedStoreNames.has(normalizedName));
      })
    : isSingleBrandTemplate
      ? stores.filter(store => restrictedStoreNames.has(String(store.store_name || '').trim().toLowerCase()))
      // Unrestricted/multi-brand templates fall through to the full roster —
      // excluding non-'store' kinds here (warehouses, head office, etc.) so
      // a facility only ever shows up for the one template restricted to it
      // above, never as a pickable "store" for a generic/network-wide
      // checklist.
      : stores.filter(store => (store.kind || 'store') === 'store');
  const selectableBrandIds = new Set(selectableStores.map(store => store.brand_id).filter(Boolean));
  const selectableBrands = isStoreManager
    ? brands.filter(brandRecord => selectableBrandIds.has(brandRecord.id))
    : brands;
  const soleSelectableStore = isStoreManager && selectableStores.length === 1
    ? selectableStores[0]
    : null;
  const isBrandLockedByTemplate = !isStoreManager && isSingleBrandTemplate;

  // If user has a store_name, auto-resolve their brand/store and lock it
  const userStore = !isStoreManager && user?.store_name
    ? stores.find(s => s.store_name === user.store_name)
    : null;
  const userBrandId = userStore?.brand_id || '';
  const isStoreLocked = !!userStore;

  // Parse existing brand back into brandId + storeId if editing
  const [selectedBrandId, setSelectedBrandId] = useState(() => {
    if (userBrandId) return userBrandId;
    if (soleSelectableStore) return soleSelectableStore.brand_id || '';
    if (isBrandLockedByTemplate) return lockedTemplateBrandId;
    if (!existingSubmission?.brand) return '';
    const found = selectableBrands.find(b => existingSubmission.brand.startsWith(b.brand_name));
    return found?.id || '';
  });
  const [selectedStoreId, setSelectedStoreId] = useState(() => {
    if (userStore) return userStore.id;
    if (soleSelectableStore) return soleSelectableStore.id;
    if (!existingSubmission?.brand) return '';
    const found = selectableStores.find(s => existingSubmission.brand.includes(s.store_name));
    return found?.id || '';
  });

  const filteredStores = selectableStores.filter(s => s.brand_id === selectedBrandId);
  const selectedBrand = selectableBrands.find(b => b.id === selectedBrandId);
  const selectedStore = selectableStores.find(s => s.id === selectedStoreId);

  // Department checklists (e.g. 5S Housekeeping) have no brand/store at
  // all — a flat Department picker replaces the brand/store cascade
  // entirely, and the chosen department's name becomes `brand` the same
  // way "Brand - Store" does for everything else.
  const [selectedDepartmentId, setSelectedDepartmentId] = useState(() => {
    if (!template.requires_department || !existingSubmission?.brand) return '';
    return departments.find(d => d.name === existingSubmission.brand)?.id || '';
  });
  const selectedDepartment = departments.find(d => d.id === selectedDepartmentId);

  const brand = template.requires_department
    ? (selectedDepartment?.name || '')
    : (selectedBrand && selectedStore
        ? `${selectedBrand.brand_name} - ${selectedStore.store_name}${selectedStore.location ? `, ${selectedStore.location}` : ''}`
        : '');
  const [auditType, setAuditType] = useState(existingSubmission?.audit_type || '');
  // The Audit Types this checklist offers. A type a submission was saved
  // with before its checklist's list changed (an older draft, or an admin
  // correcting an old audit) stays pickable on that submission.
  const auditTypeChoices = useMemo(() => {
    const offered = auditTypeOptions(template);
    const saved = existingSubmission?.audit_type;
    return saved && !offered.includes(saved) ? [...offered, saved] : offered;
  }, [template, existingSubmission?.audit_type]);
  // A Walkthrough has one free-text note per section instead of YES / NO /
  // N/A answers: not graded, no commitment date, no deviation or update
  // photos. Others, Concerns and the signatures stay.
  const isWalkthroughMode = !!template.requires_audit_type && auditType === WALKTHROUGH;
  const [sectionNotes, setSectionNotes] = useState(existingSubmission?.section_notes || {});
  const [visitNumber, setVisitNumber] = useState(existingSubmission?.visit_number || '');
  const [commitmentDate, setCommitmentDate] = useState(existingSubmission?.commitment_date || '');
  // Mystery Shopper: the day the shopper actually visited — saved as the
  // audit's date instead of the day it was uploaded. Blank on a new one so
  // it has to be picked.
  const [conductedDate, setConductedDate] = useState(() => (
    isMysteryShopper && existingSubmission?.submission_date
      ? moment(existingSubmission.submission_date).utcOffset(8).format('YYYY-MM-DD')
      : ''
  ));
  const [answers, setAnswers] = useState(initialImport?.answers || existingSubmission?.answers || {});
  const [noComments, setNoComments] = useState(initialImport?.noComments || existingSubmission?.no_comments || {});
  const [itemPhotos, setItemPhotos] = useState(existingSubmission?.item_photos || {});
  const [uploadingItemPhoto, setUploadingItemPhoto] = useState(null);
  const [others, setOthers] = useState(existingSubmission?.others || '');
  const [concernsRecs, setConcernsRecs] = useState(existingSubmission?.concerns_recommendations || '');
  const [deviationsPhotos, setDeviationsPhotos] = useState(existingSubmission?.deviations_photo_urls || []);
  const [updates, setUpdates] = useState(existingSubmission?.updates || '');
  const [updatesAttachments, setUpdatesAttachments] = useState(existingSubmission?.updates_attachment_urls || []);
  const [uploadingDeviations, setUploadingDeviations] = useState(false);
  const [uploadingUpdates, setUploadingUpdates] = useState(false);
  const [sig1Photo, setSig1Photo] = useState(existingSubmission?.signature1_photo_url || '');
  const [sig1Name, setSig1Name] = useState(existingSubmission?.signature1_name || '');
  const [sig1Position, setSig1Position] = useState(existingSubmission?.signature1_position || '');
  const [sig2Photo, setSig2Photo] = useState(existingSubmission?.signature2_photo_url || '');
  const [sig2Name, setSig2Name] = useState(existingSubmission?.signature2_name || '');
  const [sig2Position, setSig2Position] = useState(existingSubmission?.signature2_position || '');
  const [submissionDate, setSubmissionDate] = useState(() =>
    moment(existingSubmission?.submission_date || existingSubmission?.created_date || new Date()).utcOffset(8).format('YYYY-MM-DD')
  );
  const [saving, setSaving] = useState(false);
  const isAdmin = user?.user_type === 'admin';
  // Only blocks brand-new submissions — an admin correcting an already-submitted
  // audit isn't creating a new late entry, so edits stay exempt from this check.
  const submissionWindowClosed = !existingSubmission && !isTemplateAvailableNow(template);

  // Draft autosave/restore — survives accidental close/navigation

  // Draft autosave/restore — survives accidental close/navigation
  const draftKey = `audit_draft_${template.id}_${user.email}${existingSubmission?.id ? `_edit_${existingSubmission.id}` : ''}`;
  const { saveDraft, loadDraft, clearDraft } = useDraftStorage(draftKey);
  const [pendingDraft, setPendingDraft] = useState(null);

  useEffect(() => {
    if (existingSubmission) return; // editing saved submission — don't override
    if (initialImport) return; // a fresh import already reflects current intent — an old local draft would only confuse/overwrite it
    const draft = loadDraft();
    if (!draft) return;
    const hasContent =
      (draft.answers && Object.keys(draft.answers).length > 0) ||
      (draft.noComments && Object.keys(draft.noComments).length > 0) ||
      (draft.itemPhotos && Object.keys(draft.itemPhotos).length > 0) ||
      Object.values(draft.sectionNotes || {}).some(note => String(note || '').trim()) ||
      !!draft.others?.trim() || !!draft.concernsRecs?.trim() || !!draft.updates?.trim() ||
      (draft.deviationsPhotos?.length > 0) || (draft.updatesAttachments?.length > 0) ||
      !!draft.sig1Name?.trim() || !!draft.sig1Position?.trim() || !!draft.sig2Name?.trim() || !!draft.sig2Position?.trim();
    if (hasContent) setPendingDraft(draft);
  }, []);  

  const draftSnapshot = {
    selectedBrandId, selectedStoreId, answers, noComments, itemPhotos,
    others, concernsRecs, deviationsPhotos, updates, updatesAttachments,
    sig1Photo, sig1Name, sig1Position, sig2Photo, sig2Name, sig2Position,
    conductedDate, auditType, sectionNotes,
  };
  const hasProgress = useMemo(() =>
    Object.keys(answers).length > 0 ||
    Object.keys(noComments).length > 0 ||
    Object.keys(itemPhotos).length > 0 ||
    Object.values(sectionNotes).some(note => String(note || '').trim()) ||
    !!others.trim() || !!concernsRecs.trim() || !!updates.trim() ||
    deviationsPhotos.length > 0 || updatesAttachments.length > 0 ||
    !!sig1Name.trim() || !!sig1Position.trim() || !!sig2Name.trim() || !!sig2Position.trim(),
    [answers, noComments, itemPhotos, sectionNotes, others, concernsRecs, updates, deviationsPhotos, updatesAttachments, sig1Name, sig1Position, sig2Name, sig2Position]
  );
  useEffect(() => {
    const t = setTimeout(() => {
      if (hasProgress) saveDraft(draftSnapshot);
    }, 1000);
    return () => clearTimeout(t);
  });  

  useEffect(() => {
    if (!hasProgress || saving) return undefined;
    const warnBeforeUnload = (event) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', warnBeforeUnload);
    return () => window.removeEventListener('beforeunload', warnBeforeUnload);
  }, [hasProgress, saving]);

  const restoreDraft = () => {
    if (!pendingDraft) return;
    if (pendingDraft.selectedBrandId && !isStoreLocked && selectableBrandIds.has(pendingDraft.selectedBrandId)) {
      setSelectedBrandId(pendingDraft.selectedBrandId);
    }
    if (pendingDraft.selectedStoreId && !isStoreLocked && selectableStores.some(store => store.id === pendingDraft.selectedStoreId)) {
      setSelectedStoreId(pendingDraft.selectedStoreId);
    }
    if (pendingDraft.answers) setAnswers(pendingDraft.answers);
    if (pendingDraft.noComments) setNoComments(pendingDraft.noComments);
    if (pendingDraft.itemPhotos) setItemPhotos(pendingDraft.itemPhotos);
    if (pendingDraft.others != null) setOthers(pendingDraft.others);
    if (pendingDraft.concernsRecs != null) setConcernsRecs(pendingDraft.concernsRecs);
    if (pendingDraft.deviationsPhotos) setDeviationsPhotos(pendingDraft.deviationsPhotos);
    if (pendingDraft.updates != null) setUpdates(pendingDraft.updates);
    if (pendingDraft.updatesAttachments) setUpdatesAttachments(pendingDraft.updatesAttachments);
    if (pendingDraft.sig1Photo) setSig1Photo(pendingDraft.sig1Photo);
    if (pendingDraft.sig1Name != null) setSig1Name(pendingDraft.sig1Name);
    if (pendingDraft.sig1Position != null) setSig1Position(pendingDraft.sig1Position);
    if (pendingDraft.sig2Photo) setSig2Photo(pendingDraft.sig2Photo);
    if (pendingDraft.sig2Name != null) setSig2Name(pendingDraft.sig2Name);
    if (pendingDraft.sig2Position != null) setSig2Position(pendingDraft.sig2Position);
    if (pendingDraft.conductedDate) setConductedDate(pendingDraft.conductedDate);
    if (pendingDraft.auditType && auditTypeChoices.includes(pendingDraft.auditType)) setAuditType(pendingDraft.auditType);
    if (pendingDraft.sectionNotes) setSectionNotes(pendingDraft.sectionNotes);
    setPendingDraft(null);
  };

  const discardDraft = () => {
    clearDraft();
    setPendingDraft(null);
  };

  const uploadMultiplePhotos = async (files, setter, setUploading, currentCount = 0) => {
    const selected = Array.from(files);
    if (currentCount + selected.length > photoSectionLimit) {
      setPhotoError(`Each audit photo section can contain up to ${photoSectionLimit} images.`);
      return;
    }
    setUploading(true);
    setPhotoError('');
    try {
      // A few at a time, not all at once — decoding and compressing 100+
      // full-size photos in parallel can run a phone browser out of memory.
      // Each finished batch is kept, so a failure partway through doesn't
      // throw away the photos that already uploaded.
      const BATCH_SIZE = 4;
      for (let i = 0; i < selected.length; i += BATCH_SIZE) {
        const urls = await Promise.all(
          selected.slice(i, i + BATCH_SIZE).map(async (file) => {
            const compressed = await compressImage(file);
            const { file_url } = await base44.integrations.Core.UploadFile({ file: compressed });
            return file_url;
          })
        );
        setter(prev => [...prev, ...urls]);
      }
    } catch (error) {
      setPhotoError(error?.message || 'Photo upload failed.');
    } finally {
      setUploading(false);
    }
  };

  const removePhoto = (setter, index) => {
    setter(prev => prev.filter((_, i) => i !== index));
  };

  const uploadItemPhotos = async (itemId, files) => {
    setUploadingItemPhoto(itemId);
    setPhotoError('');
    try {
      // Only one photo is allowed per line item — a new upload replaces any existing one.
      const file = Array.from(files || [])[0];
      if (!file) return;
      const compressed = await compressImage(file);
      const { file_url } = await base44.integrations.Core.UploadFile({ file: compressed });
      if (!file_url) throw new Error('The photo upload did not return a file URL.');
      setItemPhotos(prev => ({ ...prev, [itemId]: [file_url] }));
    } catch (error) {
      setPhotoError(error?.message || 'Photo upload failed. Please try again.');
      throw error;
    } finally {
      setUploadingItemPhoto(null);
    }
  };

  const removeItemPhoto = (itemId, index) => {
    setItemPhotos(prev => ({ ...prev, [itemId]: (prev[itemId] || []).filter((_, i) => i !== index) }));
  }

  // Real-time camera capture target: { type: 'item'|'deviations'|'updates', itemId? }
  const [cameraTarget, setCameraTarget] = useState(null);

  const [uploadPreviewTarget, setUploadPreviewTarget] = useState(null);

  const handleUploadPreviewDone = async (stampedFiles) => {
    const target = uploadPreviewTarget;
    setUploadPreviewTarget(null);
    if (!target) return;
    if (target.type === 'item') {
      await uploadItemPhotos(target.itemId, stampedFiles);
    } else if (target.type === 'deviations') {
      await uploadMultiplePhotos(stampedFiles, setDeviationsPhotos, setUploadingDeviations, deviationsPhotos.length);
    } else if (target.type === 'updates') {
      await uploadMultiplePhotos(stampedFiles, setUpdatesAttachments, setUploadingUpdates, updatesAttachments.length);
    }
  };

  const handleCameraCapture = async (file) => {
    const target = cameraTarget;
    if (!file) return;
    try {
      if (target?.type === 'item' && target.itemId) {
        await uploadItemPhotos(target.itemId, [file]);
      } else if (target?.type === 'deviations') {
        await uploadMultiplePhotos([file], setDeviationsPhotos, setUploadingDeviations, deviationsPhotos.length);
      } else if (target?.type === 'updates') {
        await uploadMultiplePhotos([file], setUpdatesAttachments, setUploadingUpdates, updatesAttachments.length);
      }
      setCameraTarget(null);
    } catch (error) {
      // Leave the camera open so the user can retry or select a device photo.
      throw error;
    }
  };

  const allItems = useMemo(() => template.sections?.flatMap(s => s.items || []) || [], [template.sections]);
  // Most checklists are equal-weight (every item worth 1), but point-based
  // ones (e.g. Mayon's housekeeping walkthrough: 1pt minor / 5pt major) set
  // item.pts — summing that instead of counting items makes yes/no/na (and
  // the score derived from them) weighted automatically, while defaulting
  // to 1 keeps every existing checklist's math identical to before.
  const weightedCount = (list, value) => list
    .filter(it => answers[it.id] === value)
    .reduce((sum, it) => sum + itemPoints(it), 0);
  const sectionCount = template.sections?.length || 0;
  const hasNote = (sectionId) => String(sectionNotes[sectionId] || '').trim() !== '';
  const filledNoteCount = (template.sections || []).filter(sec => hasNote(sec.id)).length;
  // What a walkthrough saves in place of graded answers: its notes (blank
  // ones left out), and nothing for the parts of the form it doesn't show.
  const walkthroughPayload = () => ({
    answers: {},
    score: null,
    total_items: 0,
    yes_count: 0,
    no_count: 0,
    na_count: 0,
    no_comments: {},
    item_photos: {},
    section_notes: Object.fromEntries(
      (template.sections || [])
        .filter(sec => hasNote(sec.id))
        .map(sec => [sec.id, String(sectionNotes[sec.id]).trimEnd()])
    ),
    commitment_date: null,
    deviations_photo_urls: [],
    updates: '',
    updates_attachment_urls: [],
  });
  const [collapsedSections, setCollapsedSections] = useState(() => new Set());

  const toggleSection = (sectionId) => {
    setCollapsedSections((current) => {
      const next = new Set(current);
      if (next.has(sectionId)) next.delete(sectionId);
      else next.add(sectionId);
      return next;
    });
  };

  const setAnswer = (itemId, val) => {
    setAnswers(a => ({ ...a, [itemId]: a[itemId] === val ? undefined : val }));
    // Clear NO comment if toggling away from NO
    if (val !== 'NO') setNoComments(c => { const n = { ...c }; delete n[itemId]; return n; });
  };

  const [photoError, setPhotoError] = useState('');
  const [errorItemId, setErrorItemId] = useState(null);

  const revealItem = (itemId) => {
    if (!itemId) return;
    const section = template.sections?.find((candidate) => (candidate.items || []).some((sectionItem) => sectionItem.id === itemId));
    if (section) {
      setCollapsedSections((current) => {
        const next = new Set(current);
        next.delete(section.id);
        return next;
      });
    }
    window.setTimeout(() => {
      document.getElementById(`audit-item-${itemId}`)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }, 50);
  };

  const scrollToError = () => revealItem(errorItemId);

  const jumpToFirstUnanswered = () => {
    const item = allItems.find((candidate) => !answers[candidate.id]);
    if (item) revealItem(item.id);
  };

  const handleCancel = () => {
    if (hasProgress && !saving && !window.confirm('Leave this audit? Your current progress has been saved as a draft.')) return;
    onCancel();
  };

  const handleSubmit = async () => {
    if (submissionWindowClosed) {
      setErrorItemId(null);
      setPhotoError('The submission window for this checklist has closed. Your progress is saved as a draft — please contact an admin if this needs to be submitted late.');
      return;
    }
    if (!isStoreLocked && !brand) {
      setErrorItemId(null);
      setPhotoError(template.requires_department ? 'Please select a Department before submitting.' : 'Please select a brand and store before submitting.');
      return;
    }
    if (template.requires_audit_type && !auditType) {
      setErrorItemId(null);
      setPhotoError(`Please select the Audit Type (${listWithOr(auditTypeOptions(template).map(auditTypeLabel))}).`);
      return;
    }
    if (isMysteryShopper && !conductedDate) {
      setErrorItemId(null);
      setPhotoError('Please enter the Date Conducted — the day the mystery shopper visited.');
      return;
    }
    if (template.requires_visit_number && !visitNumber) {
      setErrorItemId(null);
      setPhotoError('Please select the Visit (First Visit or Second Visit).');
      return;
    }
    if (isWalkthroughMode) {
      if (filledNoteCount === 0) {
        setErrorItemId(null);
        setPhotoError('Please write a note for at least one category.');
        return;
      }
    } else {
      const missingPhotoItem = allItems.find(it => it.photo_required && ['YES', 'NO'].includes(answers[it.id]) && !(itemPhotos[it.id]?.length > 0));
      if (missingPhotoItem) {
        setErrorItemId(missingPhotoItem.id);
        setPhotoError(`Please upload a photo for: "${missingPhotoItem.label}"`);
        return;
      }
      const missingReasonItem = allItems.find(it => answers[it.id] === 'NO' && !(noComments[it.id]?.trim()));
      if (missingReasonItem) {
        setErrorItemId(missingReasonItem.id);
        setPhotoError(`Please provide a reason for NO: "${missingReasonItem.label}"`);
        return;
      }
    }
    if (!sig1Name.trim() || !sig1Position.trim()) {
      setErrorItemId(null);
      setPhotoError('Signature 1 name and position are required.');
      return;
    }
    if (template.requires_audit_type && (!sig2Name.trim() || !sig2Position.trim())) {
      setErrorItemId(null);
      setPhotoError('Signature 2 name and position are required for this checklist.');
      return;
    }
    if (!window.confirm('Are you sure you want to continue?')) return;
    setPhotoError('');
    setErrorItemId(null);
    setSaving(true);
    // Capture the submitter's location (reverse-geocoded to an address) —
    // not for QA checklists, which don't record location at all.
    const submitLocation = isQaChecklist ? null : await getLocation().catch(() => null);
    // A walkthrough has no answers, so no NO items and no concern tickets.
    const yes = isWalkthroughMode ? 0 : weightedCount(allItems, 'YES');
    const no = isWalkthroughMode ? 0 : weightedCount(allItems, 'NO');
    const na = isWalkthroughMode ? 0 : weightedCount(allItems, 'NA');
    const answered = yes + no;
    const score = answered > 0 ? roundScore((yes / answered) * 100) : 0;

    const payload = {
      template_id: template.id,
      template_title: template.title,
      submitted_by_email: user.email,
      submitted_by_name: user.display_name || user.full_name,
      brand: brand.trim(),
      location: existingSubmission?.id ? (existingSubmission.location || submitLocation || '') : (submitLocation || ''),
      audit_type: template.requires_audit_type ? auditType : '',
      visit_number: template.requires_visit_number ? visitNumber : '',
      commitment_date: template.requires_commitment_date ? (commitmentDate || null) : null,
      answers,
      score,
      total_items: allItems.length,
      yes_count: yes,
      no_count: no,
      na_count: na,
      others: others.trim(),
      no_comments: noComments,
      item_photos: itemPhotos,
      concerns_recommendations: concernsRecs.trim(),
      deviations_photo_urls: deviationsPhotos,
      updates: updates.trim(),
      updates_attachment_urls: updatesAttachments,
      signature1_photo_url: sig1Photo,
      signature1_name: sig1Name.trim(),
      signature1_position: sig1Position.trim(),
      signature2_photo_url: sig2Photo,
      signature2_name: sig2Name.trim(),
      signature2_position: sig2Position.trim(),
    };
    if (isWalkthroughMode) Object.assign(payload, walkthroughPayload());

    // A Mystery Shopper audit is dated by the shopper's visit; otherwise only
    // an admin correcting a submission moves its date.
    if (isMysteryShopper) {
      payload.submission_date = manilaNoon(conductedDate);
    } else if (existingSubmission?.id && isAdmin) {
      payload.submission_date = manilaNoon(submissionDate);
    }

    try {
      if (!existingSubmission && !isTemplateAvailableNow(template)) {
        setSaving(false);
        return;
      }
      if (existingSubmission?.id && !existingSubmission.is_draft) {
        // Admin editing an already-finalized submission — unchanged: no
        // ticket generation, since any concern tickets for it already exist.
        const storedSig1 = await persistSignature(sig1Photo, 'audit_signature_1');
        const storedSig2 = await persistSignature(sig2Photo, 'audit_signature_2');
        await base44.entities.AuditSubmission.update(existingSubmission.id, {
          ...payload,
          signature1_photo_url: storedSig1,
          signature2_photo_url: storedSig2,
        });
      } else {
        // Either a brand-new submission, or finalizing a draft — both are
        // "the audit is happening for real now", so both run full ticket
        // generation and go through the same validated finalize path.
        const storedSig1 = await persistSignature(sig1Photo, 'audit_signature_1');
        const storedSig2 = await persistSignature(sig2Photo, 'audit_signature_2');
        const submissionPayload = {
          ...payload,
          signature1_photo_url: storedSig1,
          signature2_photo_url: storedSig2,
          // A finalized draft keeps the date it was first saved as a draft
          // (when the audit was actually conducted), not the submit time.
          submission_date: payload.submission_date
            || (existingSubmission?.is_draft ? (existingSubmission.submission_date || existingSubmission.created_date) : null)
            || new Date().toISOString(),
          created_by: user.email,
        };
        const generatedTickets = [];

        // Prepare concern tickets, then save them with the audit in one database
        // transaction so a weak connection cannot leave partial records.
        if (template.active_ticket && no > 0) {
          const departments = await base44.entities.Department.filter({ is_active: true });
          const categories = await base44.entities.Category.filter({ is_active: true });
          for (const section of (template.sections || [])) {
            const failedItems = (section.items || []).filter(item => answers[item.id] === 'NO');
            if (!failedItems.length) continue;
            const dept = departments.find(d => (d.name || '').trim().toLowerCase() === (section.title || '').trim().toLowerCase());
            const category = categories.find(c => c.department_id === dept?.id && !c.is_audit_only) || categories.find(c => !c.is_audit_only && (c.name || '').toLowerCase().includes((section.title || '').toLowerCase()));
            // Looked up once per department (not per item) — same approver applies to every ticket in this section.
            const approver = dept ? await base44.functions.invoke('findApproverForDepartment', { department_id: dept.id }) : { data: {} };
            // One ticket per failed item, instead of merging every NO in a
            // section into a single combined ticket.
            for (const item of failedItems) {
              generatedTickets.push({
                title: `Audit NO - ${section.title}: ${item.label} (${brand})`,
                description: `Auto-generated from audit ${template.title}.\n\n- ${item.label}: ${noComments[item.id] || 'No reason provided'}`,
                department_id: dept?.id || user.department_id || '',
                department_name: dept?.name || section.title || user.department_name || '',
                handling_department_id: dept?.id || user.department_id || '',
                handling_department_name: dept?.name || section.title || user.department_name || '',
                category_id: category?.id || '',
                category_name: category?.name || 'Audit Concern',
                priority: 'high',
                image_urls: itemPhotos[item.id] || [],
                attachment_url: '',
                submitter_email: user.email,
                submitter_name: user.display_name || user.full_name,
                store_name: selectedStore?.store_name || user.store_name || '',
                status: 'open', approval_status: 'approved', approved_at: new Date().toISOString(),
                approver_email: approver.data?.approver_email || '',
                approver_name: approver.data?.approver_name || '',
                handling_history: [], escalated: false,
                sla_response_breached: false, sla_resolution_breached: false,
              });
            }
          }
        }

        const bundle = existingSubmission?.id
          ? await base44.audit.finalizeDraft(existingSubmission.id, submissionPayload, generatedTickets)
          : await base44.audit.submitBundle(submissionPayload, generatedTickets);

        // Notification delivery happens after the database transaction. It may
        // be retried independently without duplicating the audit or tickets.
        for (const ticket of (bundle.tickets || [])) {
          if (!bundle.atomic) {
            await base44.functions.invoke('calculateSLA', { ticket_id: ticket.id });
          }
          await base44.functions.invoke('sendTicketNotification', {
            ticket_id: ticket.id,
            type: 'created',
            message: `Audit concern created: ${ticket.title}`,
          }).catch(() => {});
        }
      }
      toast({
        title: existingSubmission?.is_draft
          ? 'Draft finalized and submitted successfully'
          : existingSubmission ? 'Audit updated successfully' : 'Audit submitted successfully',
      });
      clearDraft();
      onDone();
    } catch (err) {
      console.error('Audit submission failed:', err);
      setPhotoError(`Failed to save audit: ${err?.message || 'Unknown error'}`);
    } finally {
      setSaving(false);
    }
  };

  // Lightweight save: only brand/store is required, everything else can be
  // incomplete — photo/reason/signature/audit-type checks only apply at
  // real submit time. No tickets are generated for a draft; that only
  // happens when it's finalized (see handleSubmit's existingSubmission
  // branch, which calls finalize_audit_draft instead of a plain update
  // once the row is_draft).
  const handleSaveDraft = async () => {
    if (!isDraftEligible) return;
    if (!isStoreLocked && !brand) {
      setErrorItemId(null);
      setPhotoError(template.requires_department ? 'Please select a Department before saving a draft.' : 'Please select a brand and store before saving a draft.');
      return;
    }
    if (!window.confirm('Are you sure you want to continue?')) return;
    setSavingDraft(true);
    try {
      const yes = isWalkthroughMode ? 0 : weightedCount(allItems, 'YES');
      const no = isWalkthroughMode ? 0 : weightedCount(allItems, 'NO');
      const na = isWalkthroughMode ? 0 : weightedCount(allItems, 'NA');
      const answeredCount = yes + no;
      const score = answeredCount > 0 ? roundScore((yes / answeredCount) * 100) : 0;

      const draftPayload = {
        template_id: template.id,
        template_title: template.title,
        submitted_by_email: user.email,
        submitted_by_name: user.display_name || user.full_name,
        brand: brand.trim(),
        location: existingSubmission?.location || '',
        audit_type: template.requires_audit_type ? auditType : '',
        visit_number: template.requires_visit_number ? visitNumber : '',
        commitment_date: template.requires_commitment_date ? (commitmentDate || null) : null,
        answers,
        score,
        total_items: allItems.length,
        yes_count: yes,
        no_count: no,
        na_count: na,
        others: others.trim(),
        no_comments: noComments,
        item_photos: itemPhotos,
        concerns_recommendations: concernsRecs.trim(),
        deviations_photo_urls: deviationsPhotos,
        updates: updates.trim(),
        updates_attachment_urls: updatesAttachments,
        signature1_photo_url: sig1Photo,
        signature1_name: sig1Name.trim(),
        signature1_position: sig1Position.trim(),
        signature2_photo_url: sig2Photo,
        signature2_name: sig2Name.trim(),
        signature2_position: sig2Position.trim(),
        is_draft: true,
      };
      if (isWalkthroughMode) Object.assign(draftPayload, walkthroughPayload());
      // A Mystery Shopper draft carries the visit date too, once it's picked.
      if (isMysteryShopper && conductedDate) draftPayload.submission_date = manilaNoon(conductedDate);

      if (existingSubmission?.id && existingSubmission.is_draft) {
        await base44.entities.AuditSubmission.update(existingSubmission.id, draftPayload);
      } else {
        await base44.entities.AuditSubmission.create({
          ...draftPayload,
          submission_date: draftPayload.submission_date || new Date().toISOString(),
          created_by: user.email,
        });
      }

      toast({ title: 'Draft saved — resume it anytime from Drafts.' });
      clearDraft();
      onDraftSaved?.();
    } catch (err) {
      console.error('Draft save failed:', err);
      setPhotoError(`Failed to save draft: ${err?.message || 'Unknown error'}`);
    } finally {
      setSavingDraft(false);
    }
  };

  const answered = allItems.filter(it => answers[it.id]).length;
  const progress = isWalkthroughMode
    ? (sectionCount > 0 ? Math.round((filledNoteCount / sectionCount) * 100) : 0)
    : (allItems.length > 0 ? Math.round((answered / allItems.length) * 100) : 0);

  return (
    <div className="space-y-5">
      {/* Draft restore prompt */}
      {pendingDraft && (
        <div className="flex flex-col gap-3 rounded-xl border-2 border-amber-300 bg-amber-50 p-4 sm:flex-row sm:items-start sm:justify-between">
          <div className="flex items-start gap-3">
            <History className="w-5 h-5 text-amber-600 mt-0.5 shrink-0" />
            <div>
              <p className="font-semibold text-amber-800">Unsaved audit draft found</p>
              <p className="text-sm text-amber-700">
                You have an in-progress audit from {pendingDraft._savedAt ? new Date(pendingDraft._savedAt).toLocaleString() : 'earlier'}. Restore it to continue where you left off, or discard to start fresh.
              </p>
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-2 self-end sm:self-auto">
            <Button size="sm" variant="outline" onClick={discardDraft} className="border-amber-300 text-amber-800 hover:bg-amber-100">Discard</Button>
            <Button size="sm" onClick={restoreDraft} className="bg-amber-500 hover:bg-amber-600 text-white">Restore</Button>
          </div>
        </div>
      )}

      {/* Imported-from-Excel summary — shown first, before brand/store, so
          you see what got matched (or didn't) before reviewing the rest.
          Everything below is still the normal fill form, pre-filled rather
          than blank, so it's all visible and editable before submitting,
          same as clicking through by hand. */}
      {initialImport && (
        <Card className={`border-2 ${initialImport.unmatchedItems.length ? 'border-amber-200 bg-amber-50' : 'border-emerald-200 bg-emerald-50'}`}>
          <CardContent className="p-4">
            <p className={`text-sm font-semibold ${initialImport.unmatchedItems.length ? 'text-amber-800' : 'text-emerald-800'}`}>
              Imported {initialImport.matchedCount} of {initialImport.totalItems} answers from the uploaded file.
            </p>
            {initialImport.unmatchedItems.length > 0 && (
              <div className="mt-2 text-xs text-amber-700">
                <p className="font-medium">These {initialImport.unmatchedItems.length} item{initialImport.unmatchedItems.length === 1 ? '' : 's'} couldn't be matched — fill them in below:</p>
                <ul className="mt-1 list-disc pl-4 space-y-0.5">
                  {initialImport.unmatchedItems.slice(0, 8).map(it => <li key={it.id}>{it.label}</li>)}
                  {initialImport.unmatchedItems.length > 8 && <li>…and {initialImport.unmatchedItems.length - 8} more</li>}
                </ul>
              </div>
            )}
          </CardContent>
        </Card>
      )}

      {/* Brand / Store selector (or a flat Department picker, for
          department checklists — no brand/store concept applies there) */}
      <Card className="border-2 border-slate-200">
        <CardContent className="flex flex-col items-stretch gap-4 p-4 sm:flex-row sm:flex-wrap sm:items-center">
          {template.requires_department ? (
            <div className="flex flex-col gap-1.5 sm:flex-row sm:items-center sm:gap-2">
              <label className="text-sm font-semibold text-slate-700 whitespace-nowrap">Department:</label>
              <Select value={selectedDepartmentId} onValueChange={setSelectedDepartmentId}>
                <SelectTrigger className="w-64 h-9">
                  <SelectValue placeholder="Select department..." />
                </SelectTrigger>
                <SelectContent>
                  {departments.map(d => (
                    <SelectItem key={d.id} value={d.id}>{d.name}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          ) : isStoreLocked ? (
            // User has a fixed store — show it as read-only
            <div className="flex items-center gap-3">
              <div>
                <p className="text-xs text-slate-500 mb-0.5">Brand</p>
                <p className="font-semibold text-slate-900">{brands.find(b => b.id === userBrandId)?.brand_name || '-'}</p>
              </div>
              <div className="text-slate-300">·</div>
              <div>
                <p className="text-xs text-slate-500 mb-0.5">Store</p>
                <p className="font-semibold text-slate-900">{userStore.store_name}{userStore.location ? `, ${userStore.location}` : ''}</p>
              </div>
            </div>
          ) : isStoreManager && selectableStores.length === 0 ? (
            <div className="w-full rounded-xl border border-amber-200 bg-amber-50 p-4">
              <p className="font-semibold text-amber-900">No eligible assigned store</p>
              <p className="mt-1 text-sm text-amber-700">This audit template is not assigned to any store currently linked to your branch manager account. Contact an administrator to update the store assignment.</p>
            </div>
          ) : isBrandLockedByTemplate ? (
            // This template is scoped to a single brand — only the store needs picking.
            <>
              <div className="flex items-center gap-3">
                <p className="text-xs text-slate-500 mb-0.5">Brand</p>
                <p className="font-semibold text-slate-900">{selectableBrands.find(b => b.id === lockedTemplateBrandId)?.brand_name || '-'}</p>
              </div>
              <div className="flex flex-col gap-1.5 sm:flex-row sm:items-center sm:gap-2">
                <label className="text-sm font-semibold text-slate-700 whitespace-nowrap">Store:</label>
                <StoreCombobox stores={filteredStores} value={selectedStoreId} onChange={setSelectedStoreId} />
              </div>
            </>
          ) : (
            <>
              <div className="flex flex-col gap-1.5 sm:flex-row sm:items-center sm:gap-2">
                <label className="text-sm font-semibold text-slate-700 whitespace-nowrap">Brand:</label>
                <Select value={selectedBrandId} onValueChange={(val) => { setSelectedBrandId(val); setSelectedStoreId(''); }}>
                  <SelectTrigger className="w-48 h-9">
                    <SelectValue placeholder="Select brand..." />
                  </SelectTrigger>
                  <SelectContent>
                    {selectableBrands.map(b => (
                      <SelectItem key={b.id} value={b.id}>{b.brand_name}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="flex flex-col gap-1.5 sm:flex-row sm:items-center sm:gap-2">
                <label className="text-sm font-semibold text-slate-700 whitespace-nowrap">Store:</label>
                <StoreCombobox
                  stores={filteredStores}
                  value={selectedStoreId}
                  onChange={setSelectedStoreId}
                  disabled={!selectedBrandId}
                  placeholder={selectedBrandId ? 'Select store...' : 'Select brand first'}
                />
              </div>
            </>
          )}
        </CardContent>
      </Card>

      {/* Audit Type — only for templates that opted in */}
      {(template.requires_audit_type || template.requires_visit_number || template.requires_commitment_date || isMysteryShopper) && (
        <Card className="border-2 border-slate-200">
          <CardContent className="flex flex-wrap items-center gap-6 p-4">
            {template.requires_audit_type && (
              <div className="flex items-center gap-3">
                <label className="text-sm font-semibold text-slate-700 whitespace-nowrap">Audit Type:</label>
                <Select value={auditType} onValueChange={setAuditType}>
                  <SelectTrigger className="w-56 h-9">
                    <SelectValue placeholder="Select audit type..." />
                  </SelectTrigger>
                  <SelectContent>
                    {auditTypeChoices.map(code => (
                      <SelectItem key={code} value={code}>{auditTypeLabel(code)}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            )}
            {isMysteryShopper && (
              <div className="flex items-center gap-3">
                <label className="text-sm font-semibold text-slate-700 whitespace-nowrap">Date Conducted:</label>
                <input
                  type="date"
                  value={conductedDate}
                  max={moment().utcOffset(8).format('YYYY-MM-DD')}
                  onChange={e => setConductedDate(e.target.value)}
                  className="border border-slate-300 rounded-md px-2 py-1.5 h-9 text-sm text-slate-700 focus:outline-none focus:border-[#1fd655]"
                />
              </div>
            )}
            {template.requires_visit_number && (
              <div className="flex items-center gap-3">
                <label className="text-sm font-semibold text-slate-700 whitespace-nowrap">Visits:</label>
                <Select value={visitNumber} onValueChange={setVisitNumber}>
                  <SelectTrigger className="w-56 h-9">
                    <SelectValue placeholder="Select visit..." />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="first">First Visit</SelectItem>
                    <SelectItem value="second">Second Visit</SelectItem>
                  </SelectContent>
                </Select>
              </div>
            )}
            {template.requires_commitment_date && !isWalkthroughMode && (
              <div className="flex items-center gap-3">
                <label className="text-sm font-semibold text-slate-700 whitespace-nowrap">Commitment Date:</label>
                <input
                  type="date"
                  value={commitmentDate}
                  onChange={e => setCommitmentDate(e.target.value)}
                  className="border border-slate-300 rounded-md px-2 py-1.5 h-9 text-sm text-slate-700 focus:outline-none focus:border-[#1fd655]"
                />
              </div>
            )}
          </CardContent>
        </Card>
      )}

      {/* Admin-editable audit date (a Mystery Shopper audit uses Date Conducted above) */}
      {existingSubmission && isAdmin && !isMysteryShopper && (
        <Card className="border-2 border-slate-200">
          <CardContent className="p-4 flex items-center gap-3">
            <label className="text-sm font-semibold text-slate-700 whitespace-nowrap">Audit Date:</label>
            <input
              type="date"
              value={submissionDate}
              onChange={e => setSubmissionDate(e.target.value)}
              className="border border-slate-300 rounded-md px-2 py-1.5 text-sm text-slate-700 focus:outline-none focus:border-[#1fd655]"
            />
          </CardContent>
        </Card>
      )}

      {/* Sticky progress and navigation */}
      <div className="sticky top-20 z-20 -mx-2 rounded-2xl border border-slate-200 bg-white/95 p-3 shadow-md backdrop-blur sm:mx-0 sm:p-4">
        <div className="flex items-center justify-between gap-3">
          <div className="min-w-0 flex-1">
            <div className="mb-2 flex items-center justify-between gap-3">
              <span className="text-sm font-semibold text-slate-700">{isWalkthroughMode ? 'Walkthrough notes' : 'Checklist progress'}</span>
              <span className="text-xs font-semibold tabular-nums text-emerald-700">{progress}%</span>
            </div>
            <div className="h-2 overflow-hidden rounded-full bg-slate-200">
              <div className="h-2 rounded-full bg-emerald-600 transition-all duration-300" style={{ width: `${progress}%` }} />
            </div>
            <div className="mt-2 flex items-center justify-between gap-3 text-xs text-slate-500">
              <span>
                {isWalkthroughMode
                  ? `${filledNoteCount}/${sectionCount} categories with notes`
                  : `${answered}/${allItems.length} answered`}
              </span>
              {hasProgress && <span className="hidden text-emerald-700 sm:inline">Draft autosaves securely</span>}
            </div>
          </div>
          {!isWalkthroughMode && answered < allItems.length && (
            <Button type="button" variant="outline" size="sm" onClick={jumpToFirstUnanswered} className="shrink-0 gap-1.5 border-emerald-200 text-emerald-800 hover:bg-emerald-50">
              <ListChecks className="h-4 w-4" />
              <span className="hidden sm:inline">Next unanswered</span>
              <span className="sm:hidden">Next</span>
            </Button>
          )}
        </div>
      </div>

      {/* Sections — a walkthrough gets one note box per section instead of its items */}
      {isWalkthroughMode && template.sections?.map(sec => (
        <Card key={sec.id} className={`border-2 shadow-sm transition-colors ${hasNote(sec.id) ? 'border-emerald-200' : 'border-slate-200'}`}>
          <CardHeader className="px-4 pb-2 pt-4 sm:px-5">
            <CardTitle className="text-sm font-bold uppercase tracking-wide text-emerald-700">{sec.title}</CardTitle>
            {sec.persons_in_charge && (
              <p className="mt-0.5 text-[11px] text-slate-400">Persons in charge: {sec.persons_in_charge}</p>
            )}
          </CardHeader>
          <CardContent className="px-4 pb-4 sm:px-5">
            <textarea
              className="w-full border border-slate-300 rounded-md p-2 text-sm resize-y focus:outline-none focus:border-[#1fd655]"
              rows={4}
              placeholder="Notes for this category (leave blank if none)..."
              value={sectionNotes[sec.id] || ''}
              onChange={e => setSectionNotes(current => ({ ...current, [sec.id]: e.target.value }))}
            />
          </CardContent>
        </Card>
      ))}
      {!isWalkthroughMode && template.sections?.map(sec => {
        const sectionItems = sec.items || [];
        const sectionAnswered = sectionItems.filter((item) => answers[item.id]).length;
        const collapsed = collapsedSections.has(sec.id);
        const complete = sectionItems.length > 0 && sectionAnswered === sectionItems.length;
        return (
        <Card key={sec.id} className={`border-2 shadow-sm transition-colors ${complete ? 'border-emerald-200' : 'border-slate-200'}`}>
          <CardHeader className="p-0">
            <button type="button" onClick={() => toggleSection(sec.id)} className="flex w-full items-center justify-between gap-3 rounded-t-xl px-4 py-4 text-left hover:bg-slate-50 sm:px-5" aria-expanded={!collapsed}>
              <div className="min-w-0">
                <CardTitle className="truncate text-sm font-bold uppercase tracking-wide text-emerald-700">{sec.title}</CardTitle>
                <p className="mt-1 text-xs font-medium text-slate-500">{sectionAnswered} of {sectionItems.length} answered</p>
                {sec.persons_in_charge && (
                  <p className="mt-0.5 truncate text-[11px] text-slate-400">Persons in charge: {sec.persons_in_charge}</p>
                )}
              </div>
              <div className="flex shrink-0 items-center gap-2">
                {complete && <Badge className="border-0 bg-emerald-100 text-emerald-700">Complete</Badge>}
                <ChevronDown className={`h-5 w-5 text-slate-400 transition-transform ${collapsed ? '-rotate-90' : ''}`} />
              </div>
            </button>
          </CardHeader>
          {!collapsed && <CardContent className="space-y-2 px-4 pb-4 sm:px-5">
            {(sec.items || []).map((item, idx) => (
              <div key={item.id} id={`audit-item-${item.id}`} className={`rounded-lg border-b border-slate-100 py-2 transition-colors last:border-0 ${errorItemId === item.id ? 'bg-rose-50 px-2 ring-1 ring-rose-200' : ''}`}>
                <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                  <div className="min-w-0 flex-1">
                    <p className="text-sm leading-6 text-slate-800">
                      {idx + 1}. {item.label}
                      {item.pts != null && item.pts !== 1 && (
                        <span className="ml-1.5 inline-block rounded border border-slate-200 bg-slate-50 px-1.5 py-0.5 align-middle text-[10px] font-bold text-slate-500">{item.pts} pt{item.pts === 1 ? '' : 's'}</span>
                      )}
                    </p>
                    {item.photo_required && (
                      <span className={`mt-1 inline-flex items-center gap-1 text-[11px] font-semibold ${['YES', 'NO'].includes(answers[item.id]) && !(itemPhotos[item.id]?.length > 0) ? 'text-rose-600' : 'text-slate-400'}`}>
                        <Camera className="h-3 w-3" /> Photo required for Yes or No
                      </span>
                    )}
                  </div>
                  <div className="grid w-full flex-shrink-0 grid-cols-3 gap-2 sm:flex sm:w-auto sm:items-center">
                    {['YES', 'NO', 'NA'].map(opt => (
                      <button
                        key={opt}
                        onClick={() => setAnswer(item.id, opt)}
                        className={`min-h-11 rounded-lg border-2 px-3 py-2 text-xs font-bold transition-all sm:min-h-0 sm:rounded-md sm:py-1 ${
                          answers[item.id] === opt
                            ? opt === 'YES' ? 'bg-green-500 border-green-500 text-white'
                              : opt === 'NO' ? 'bg-red-500 border-red-500 text-white'
                              : 'bg-slate-400 border-slate-400 text-white'
                            : 'bg-white border-slate-300 text-slate-500 hover:border-slate-400'
                        }`}
                      >
                        {opt === 'NA' ? 'N/A' : opt}
                      </button>
                    ))}
                  </div>
                </div>
                {answers[item.id] === 'NO' && (
                  <textarea
                    className="mt-2 w-full border border-red-200 bg-red-50 rounded-md p-2 text-sm resize-none focus:outline-none focus:border-red-400 placeholder-red-300"
                    rows={2}
                    placeholder="Reason for NO..."
                    value={noComments[item.id] || ''}
                    onChange={e => setNoComments(c => ({ ...c, [item.id]: e.target.value }))}
                  />
                )}
                {item.photo_required && (
                  <div className="mt-2 space-y-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <label className={`inline-flex items-center gap-2 ${uploadingItemPhoto === item.id ? 'pointer-events-none opacity-50' : 'cursor-pointer'} bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-medium px-2.5 py-1 rounded-md border border-slate-300 transition-colors`}>
                        {uploadingItemPhoto === item.id ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : (itemPhotos[item.id]?.length ? '+ Replace Photo' : '+ Add Photo')}
                        <input type="file" accept="image/jpeg,image/png,image/jpg" className="hidden"
                          onChange={e => { const picked = Array.from(e.target.files); e.target.value = ''; if (picked.length) setUploadPreviewTarget({ type: 'item', itemId: item.id, files: picked, itemKey: item.id }); }} />
                      </label>
                      <button
                        type="button"
                        disabled={uploadingItemPhoto === item.id}
                        onClick={() => setCameraTarget({ type: 'item', itemId: item.id })}
                        className="inline-flex items-center gap-2 disabled:opacity-50 bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-medium px-2.5 py-1 rounded-md border border-slate-300 transition-colors"
                      >
                        {uploadingItemPhoto === item.id ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <><Camera className="w-3.5 h-3.5" /> Take Photo</>}
                      </button>
                    </div>
                    {(itemPhotos[item.id]?.length > 0) && (
                      <div className="flex flex-wrap gap-2">
                        {itemPhotos[item.id].map((url, i) => (
                          <div key={i} className="relative group">
                            <PhotoThumb url={url} alt={`Item photo ${i+1}`} className="h-20 w-20 object-cover rounded-md border border-slate-200" />
                            <button onClick={() => removeItemPhoto(item.id, i)}
                              className="absolute -right-1.5 -top-1.5 flex h-7 w-7 items-center justify-center rounded-full bg-red-500 text-xs text-white opacity-100 transition-opacity sm:h-5 sm:w-5 sm:opacity-0 sm:group-hover:opacity-100">✕</button>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </div>
            ))}
          </CardContent>}
        </Card>
      )})}

      {/* Extra fields */}
      <Card className="border-2 border-slate-200 shadow-sm">
        <CardContent className="p-5 space-y-5">
          {/* Others */}
          <div className="space-y-1">
            <label className="text-sm font-semibold text-slate-700">Others</label>
            <textarea
              className="w-full border border-slate-300 rounded-md p-2 text-sm resize-none focus:outline-none focus:border-[#1fd655]"
              rows={3}
              value={others}
              onChange={e => setOthers(e.target.value)}
            />
          </div>

          {/* Concerns and Recommendations */}
          <div className="space-y-1">
            <label className="text-sm font-semibold text-slate-700">Concerns and Recommendations</label>
            <textarea
              className="w-full border border-slate-300 rounded-md p-2 text-sm resize-none focus:outline-none focus:border-[#1fd655]"
              rows={3}
              value={concernsRecs}
              onChange={e => setConcernsRecs(e.target.value)}
            />
          </div>

          {/* Deviations, Updates and their photos — not part of a walkthrough */}
          {!isWalkthroughMode && (<>
          <div className="space-y-2">
            <label className="text-sm font-semibold text-slate-700">Deviations</label>
            <div className="flex items-center gap-2">
              <label className={`inline-flex items-center gap-2 ${uploadingDeviations ? 'pointer-events-none opacity-50' : 'cursor-pointer'} bg-slate-100 hover:bg-slate-200 text-slate-700 text-sm font-medium px-3 py-1.5 rounded-md border border-slate-300 transition-colors`}>
                {uploadingDeviations ? <Loader2 className="w-4 h-4 animate-spin" /> : '+ Add Photos'}
                <input type="file" accept="image/jpeg,image/png,image/jpg" multiple className="hidden"
                onChange={e => { const picked = Array.from(e.target.files); e.target.value = ''; if (picked.length) setUploadPreviewTarget({ type: 'deviations', files: picked, itemKey: 'deviations' }); }} />
              </label>
              <button
                type="button"
                disabled={uploadingDeviations}
                onClick={() => setCameraTarget({ type: 'deviations' })}
                className="inline-flex items-center gap-2 disabled:opacity-50 bg-slate-100 hover:bg-slate-200 text-slate-700 text-sm font-medium px-3 py-1.5 rounded-md border border-slate-300 transition-colors"
              >
                {uploadingDeviations ? <Loader2 className="w-4 h-4 animate-spin" /> : <><Camera className="w-4 h-4" /> Take Photo</>}
              </button>
            </div>
            {deviationsPhotos.length > 0 && (
              <div className="flex flex-wrap gap-2 mt-1">
                {deviationsPhotos.map((url, i) => (
                  <div key={i} className="relative group">
                    <PhotoThumb url={url} alt={`Item photo ${i+1}`} className="h-20 w-20 object-cover rounded-md border border-slate-200" />
                    <button onClick={() => removePhoto(setDeviationsPhotos, i)}
                      className="absolute -top-1.5 -right-1.5 bg-red-500 text-white rounded-full w-5 h-5 text-xs flex items-center justify-center opacity-0 group-hover:opacity-100 transition-opacity">✕</button>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Updates */}
          <div className="space-y-1">
            <label className="text-sm font-semibold text-slate-700">Updates</label>
            <textarea
              className="w-full border border-slate-300 rounded-md p-2 text-sm resize-none focus:outline-none focus:border-[#1fd655]"
              rows={3}
              value={updates}
              onChange={e => setUpdates(e.target.value)}
            />
          </div>

          {/* Updates Attachment */}
          <div className="space-y-2">
            <label className="text-sm font-semibold text-slate-700">Updates Attachment</label>
            <div className="flex items-center gap-2">
              <label className={`inline-flex items-center gap-2 ${uploadingUpdates ? 'pointer-events-none opacity-50' : 'cursor-pointer'} bg-slate-100 hover:bg-slate-200 text-slate-700 text-sm font-medium px-3 py-1.5 rounded-md border border-slate-300 transition-colors`}>
                {uploadingUpdates ? <Loader2 className="w-4 h-4 animate-spin" /> : '+ Add Photos'}
                <input type="file" accept="image/jpeg,image/png,image/jpg" multiple className="hidden"
                  onChange={e => { const picked = Array.from(e.target.files); e.target.value = ''; if (picked.length) setUploadPreviewTarget({ type: 'updates', files: picked, itemKey: 'updates' }); }} />
              </label>
              <button
                type="button"
                disabled={uploadingUpdates}
                onClick={() => setCameraTarget({ type: 'updates' })}
                className="inline-flex items-center gap-2 disabled:opacity-50 bg-slate-100 hover:bg-slate-200 text-slate-700 text-sm font-medium px-3 py-1.5 rounded-md border border-slate-300 transition-colors"
              >
                {uploadingUpdates ? <Loader2 className="w-4 h-4 animate-spin" /> : <><Camera className="w-4 h-4" /> Take Photo</>}
              </button>
            </div>
            {updatesAttachments.length > 0 && (
              <div className="flex flex-wrap gap-2 mt-1">
                {updatesAttachments.map((url, i) => (
                  <div key={i} className="relative group">
                    <PhotoThumb url={url} alt={`Update ${i+1}`} className="h-24 w-24 object-cover rounded-md border border-slate-200" />
                    <button onClick={() => removePhoto(setUpdatesAttachments, i)}
                      className="absolute -top-1.5 -right-1.5 bg-red-500 text-white rounded-full w-5 h-5 text-xs flex items-center justify-center opacity-0 group-hover:opacity-100 transition-opacity">✕</button>
                  </div>
                ))}
              </div>
            )}
          </div>
          </>)}

          {/* Signatures */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-6 pt-2">
            <div className="space-y-2 border-2 border-slate-200 rounded-lg p-4">
              <label className="text-sm font-semibold text-slate-700">Signature 1 <span className="text-red-500">*</span></label>
              <SignaturePad value={sig1Photo} onChange={setSig1Photo} allowUpload={isQaChecklist} />
              <Input placeholder="Enter your name here" value={sig1Name} onChange={e => setSig1Name(e.target.value)} className="h-9 text-sm" />
              <Input placeholder="Enter your position here" value={sig1Position} onChange={e => setSig1Position(e.target.value)} className="h-9 text-sm" />
            </div>
            <div className="space-y-2 border-2 border-slate-200 rounded-lg p-4">
              <label className="text-sm font-semibold text-slate-700">
                Signature 2 {template.requires_audit_type ? <span className="text-red-500">*</span> : <span className="text-slate-400 text-xs font-normal">(optional)</span>}
              </label>
              <SignaturePad value={sig2Photo} onChange={setSig2Photo} allowUpload={isQaChecklist} />
              <Input placeholder="Enter your name here" value={sig2Name} onChange={e => setSig2Name(e.target.value)} className="h-9 text-sm" />
              <Input placeholder="Enter your position here" value={sig2Position} onChange={e => setSig2Position(e.target.value)} className="h-9 text-sm" />
            </div>
          </div>
        </CardContent>
      </Card>

      {/* Actions */}
      {photoError && (
        <p
          onClick={scrollToError}
          className={`text-sm text-red-600 bg-red-50 border border-red-200 rounded-md px-3 py-2 text-right ${errorItemId ? 'cursor-pointer hover:bg-red-100' : ''}`}
        >
          {photoError}
        </p>
      )}
      {submissionWindowClosed && (
        <p className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-800">
          The submission window for this checklist has closed. Contact an admin if this needs to be submitted late.
        </p>
      )}
      <div className="sticky bottom-0 z-20 -mx-4 flex justify-end gap-3 border-t border-slate-200 bg-white/95 px-4 pb-[max(1rem,env(safe-area-inset-bottom))] pt-3 backdrop-blur sm:static sm:mx-0 sm:border-0 sm:bg-transparent sm:px-0 sm:pb-4">
        <Button variant="outline" onClick={handleCancel}>Cancel</Button>
        {isDraftEligible && !(existingSubmission && !existingSubmission.is_draft) && (
          <Button
            variant="outline"
            onClick={handleSaveDraft}
            disabled={savingDraft || saving || (!isStoreLocked && !brand)}
            className="gap-2 border-amber-300 text-amber-700 hover:bg-amber-50"
          >
            {savingDraft ? <Loader2 className="w-4 h-4 animate-spin" /> : <FileEdit className="w-4 h-4" />}
            Save as Draft
          </Button>
        )}
        <Button
          onClick={handleSubmit}
          disabled={saving || savingDraft || (isWalkthroughMode ? filledNoteCount === 0 : answered === 0) || (!isStoreLocked && !brand) || submissionWindowClosed}
          className="bg-[#1fd655] hover:bg-[#1bc14c] text-slate-900 font-semibold gap-2"
        >
          {saving ? <Loader2 className="w-4 h-4 animate-spin" /> : <CheckCircle2 className="w-4 h-4" />}
          {existingSubmission && !existingSubmission.is_draft ? 'Update Audit' : 'Submit Audit'}
        </Button>
      </div>

      {cameraTarget && (
        <CameraCapture onCapture={handleCameraCapture} onClose={() => setCameraTarget(null)} stamp={!isQaChecklist} />
      )}

      {uploadPreviewTarget && (
        <PhotoUploadPreview
          files={uploadPreviewTarget.files}
          storeName={selectedStore?.store_name || user.store_name || ''}
          templateId={template.id}
          itemKey={uploadPreviewTarget.itemKey}
          onDone={handleUploadPreviewDone}
          onClose={() => setUploadPreviewTarget(null)}
          stamp={!isQaChecklist}
        />
      )}
    </div>
  );
}

