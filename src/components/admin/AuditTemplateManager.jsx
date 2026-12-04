import React, { useState } from 'react';
import { base44 } from '@/api/base44Client';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Plus, Pencil, Trash2, ClipboardList, Sparkles, Copy, GripVertical } from "lucide-react";
import { useSearchAndPaginate } from '@/hooks/useSearchAndPaginate';
import AdminSearchBar from './AdminSearchBar';
import { DragDropContext, Droppable, Draggable } from "@hello-pangea/dnd";
import { Switch } from "@/components/ui/switch";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import StoreMultiSelect from "@/components/admin/StoreMultiSelect";
import { CHECKLIST_CATEGORIES, normalizeChecklistCategory } from '@/lib/checklistCategories';
import { WALKTHROUGH, auditTypeLabel, auditTypeOptions, listWithOr } from '@/lib/auditTypes';

// Presets are looked up by their exact matching Category title, not by
// brand tab — a tab can hold multiple different checklists, so the preset
// must only ever apply to the one checklist it was built for.
const TITLE_PRESETS = {};

const TEMPLATE_GROUPS = [
  { value: 'angels-pizza', label: "Angel's Pizza" },
  { value: 'figaro', label: 'Figaro' },
  { value: 'tien-ma', label: 'Tien Ma' },
  { value: 'koobideh-kebab', label: 'Koobideh Kebab' },
  { value: 'angels-pizza-express', label: "Angel's Pizza Express" },
  { value: 'qa', label: 'QA' },
  { value: 'others', label: 'Others' },
];

// Templates saved before brand tabs existed have no template_group (or the
// old generic 'ap' value) — treat those as Angel's Pizza so nothing already
// created goes missing from the list.
function normalizeGroup(group) {
  return (!group || group === 'ap') ? 'angels-pizza' : group;
}

// Templates can be restricted to dozens of stores — showing the raw
// comma-joined list breaks the card layout, so collapse it to a count with
// a click-to-expand panel sectioned by brand, both sorted alphabetically.
function RestrictedStoresBadge({ restrictions }) {
  const [open, setOpen] = useState(false);
  if (!restrictions?.length) return null;
  if (restrictions.length === 1) {
    const r = restrictions[0];
    return <span className="text-xs text-blue-600 font-medium">🏪 {r.brand_name} — {r.store_name}</span>;
  }

  const groups = {};
  restrictions.forEach(r => {
    const brandName = r.brand_name || 'Other';
    if (!groups[brandName]) groups[brandName] = [];
    groups[brandName].push(r.store_name);
  });
  const sortedGroups = Object.entries(groups)
    .map(([brandName, storeNames]) => ({ brandName, storeNames: [...storeNames].sort((a, b) => a.localeCompare(b)) }))
    .sort((a, b) => a.brandName.localeCompare(b.brandName));

  return (
    <div className="relative inline-block" onClick={(e) => e.stopPropagation()}>
      <button
        type="button"
        onClick={() => setOpen(v => !v)}
        className="inline-flex items-center gap-1 rounded-full border border-blue-200 bg-blue-50 px-2 py-1 text-xs font-semibold text-blue-700 hover:bg-blue-100"
      >
        🏪 {restrictions.length} stores
      </button>
      {open && (
        <div className="absolute left-0 top-full z-20 mt-1 w-64 max-h-64 overflow-y-auto rounded-lg border border-slate-200 bg-white p-2 text-xs leading-5 text-slate-600 shadow-lg">
          {sortedGroups.map(g => (
            <div key={g.brandName} className="mb-2 last:mb-0">
              <p className="font-bold uppercase tracking-wide text-slate-400 text-[10px]">{g.brandName}</p>
              <p>{g.storeNames.join(', ')}</p>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function genId() {
  return Math.random().toString(36).slice(2, 9);
}

function formatTimeLabel(hhmm) {
  if (!hhmm) return '';
  const [h, m] = hhmm.split(':').map(Number);
  const period = h >= 12 ? 'PM' : 'AM';
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${h12}:${String(m).padStart(2, '0')} ${period}`;
}

const matchesTemplate = (t, q) => t.title?.toLowerCase().includes(q);

export default function AuditTemplateManager() {
  const qc = useQueryClient();
  const [dialogOpen, setDialogOpen] = useState(false);
  const [editing, setEditing] = useState(null); // null = new
  const [groupTab, setGroupTab] = useState('angels-pizza');

  const { data: templates = [], isLoading } = useQuery({
    queryKey: ['audit-templates'],
    queryFn: () => base44.entities.AuditTemplate.list('-created_date', 100),
  });

  const { data: auditCategories = [] } = useQuery({
    queryKey: ['audit-only-categories'],
    queryFn: async () => {
      const cats = await base44.entities.Category.list();
      return cats.filter(c => c.is_audit_only && c.is_active);
    },
  });

  const { data: brands = [] } = useQuery({
    queryKey: ['brands-active'],
    queryFn: () => base44.entities.Brand.filter({ is_active: true }, 'brand_name', 200),
  });

  const { data: stores = [] } = useQuery({
    // Every kind of store (facilities too) — its own key, since
    // ['stores-active'] holds store-kind ones only.
    queryKey: ['stores-active', 'any-kind'],
    queryFn: () => base44.entities.Store.filter({ is_active: true }, 'store_name', 2000),
  });

  const saveMutation = useMutation({
    mutationFn: (data) =>
      editing?.id
        ? base44.entities.AuditTemplate.update(editing.id, data)
        : base44.entities.AuditTemplate.create(data),
    onSuccess: () => { qc.invalidateQueries(['audit-templates']); setDialogOpen(false); },
  });

  const deleteMutation = useMutation({
    mutationFn: (id) => base44.entities.AuditTemplate.delete(id),
    onSuccess: () => qc.invalidateQueries(['audit-templates']),
  });

  const toggleActive = (tmpl) => {
    base44.entities.AuditTemplate.update(tmpl.id, { is_active: !tmpl.is_active })
      .then(() => qc.invalidateQueries(['audit-templates']));
  };

  const openNew = () => { setEditing(null); setDialogOpen(true); };
  const openEdit = (t) => { setEditing(t); setDialogOpen(true); };
  // Duplicate — pre-fills a new template with the source's sections, store
  // restrictions, and timing, but clears the title (it must be picked fresh
  // from the Category dropdown, since titles must be unique) and drops the
  // id so Save creates a new row instead of overwriting the original.
  const openDuplicate = (t) => {
    setEditing({
      ...t,
      id: undefined,
      title: '',
      sections: t.sections ? JSON.parse(JSON.stringify(t.sections)) : [],
      store_restrictions: t.store_restrictions ? JSON.parse(JSON.stringify(t.store_restrictions)) : [],
    });
    setDialogOpen(true);
  };

  const visibleTemplates = templates.filter(t => normalizeGroup(t.template_group) === groupTab);
  const { search, setSearch, page, setPage, totalPages, pageItems, filteredCount } = useSearchAndPaginate(visibleTemplates, matchesTemplate);

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <h2 className="text-xl font-bold text-slate-900">Audit Templates</h2>
          <p className="text-sm text-slate-500">Create and manage audit checklist forms</p>
        </div>
        <Button onClick={openNew} className="bg-[#1fd655] hover:bg-[#1bc14c] text-slate-900 font-semibold gap-2">
          <Plus className="w-4 h-4" /> New Template
        </Button>
      </div>

      <Tabs value={groupTab} onValueChange={setGroupTab}>
        <TabsList className="flex h-auto max-w-full flex-wrap gap-1 rounded-xl border border-slate-200 bg-white p-1 shadow-sm">
          {TEMPLATE_GROUPS.map(g => (
            <TabsTrigger key={g.value} value={g.value} className="data-[state=active]:bg-[#1fd655] data-[state=active]:text-slate-900 data-[state=active]:font-bold rounded-lg px-4 h-9 transition-all">
              {g.label}
            </TabsTrigger>
          ))}
        </TabsList>
      </Tabs>

      {isLoading ? (
        <p className="text-slate-400 text-sm">Loading...</p>
      ) : visibleTemplates.length === 0 ? (
        <Card className="border-2 border-dashed border-slate-200">
          <CardContent className="py-16 text-center">
            <ClipboardList className="w-12 h-12 text-slate-300 mx-auto mb-3" />
            <p className="text-slate-400">No {TEMPLATE_GROUPS.find(g => g.value === groupTab)?.label} templates yet. Create one to get started.</p>
          </CardContent>
        </Card>
      ) : (
        <>
        <AdminSearchBar value={search} onChange={setSearch} placeholder="Search templates..." wrapperClassName="relative" />
        {filteredCount === 0 && (
          <p className="text-slate-400 text-sm text-center py-8">No templates match "{search}"</p>
        )}
        <div className="grid gap-4">
          {pageItems.map(t => (
            <Card key={t.id} className="border-2 border-slate-200 shadow-sm">
              <CardContent className="p-5 flex items-center justify-between gap-4">
                <div className="flex items-center gap-3 flex-1 min-w-0">
                  <div className="w-10 h-10 rounded-lg bg-[#1fd655]/10 flex items-center justify-center flex-shrink-0">
                    <ClipboardList className="w-5 h-5 text-[#1fd655]" />
                  </div>
                  <div className="min-w-0">
                    <p className="font-semibold text-slate-900 truncate">{t.title}</p>
                    {t.description && <p className="text-xs text-slate-500 truncate">{t.description}</p>}
                    <p className="text-xs text-slate-400 mt-0.5">
                      {t.sections?.length || 0} section(s) · {t.sections?.reduce((s, sec) => s + (sec.items?.length || 0), 0)} items
                    </p>
                    {(t.store_restrictions?.length > 0 || t.store_name) ? (
                      <div className="mt-0.5">
                        <RestrictedStoresBadge restrictions={t.store_restrictions?.length > 0 ? t.store_restrictions : [{ brand_name: t.brand_name, store_name: t.store_name }]} />
                      </div>
                    ) : (
                      <p className="text-xs text-green-600 mt-0.5 font-medium">👥 Visible to QA</p>
                    )}
                    {t.has_time_restriction && t.available_from_time && t.available_to_time ? (
                      <p className="text-xs text-amber-600 mt-0.5 font-medium">
                        ⏰ {formatTimeLabel(t.available_from_time)} – {formatTimeLabel(t.available_to_time)}{t.available_to_time < t.available_from_time ? ' (next day)' : ''}
                      </p>
                    ) : (
                      <p className="text-xs text-slate-400 mt-0.5">⏰ No time restriction</p>
                    )}
                    {t.active_ticket && (
                      <p className="text-xs text-purple-600 mt-0.5 font-medium">🎫 Active Ticket — auto-creates ticket on NO</p>
                    )}
                  </div>
                </div>
                <div className="flex items-center gap-3 flex-shrink-0">
                  <div className="flex items-center gap-2">
                    <span className="text-xs text-slate-500">{t.is_active ? 'Active' : 'Inactive'}</span>
                    <Switch checked={!!t.is_active} onCheckedChange={() => toggleActive(t)} />
                  </div>
                  <Button variant="outline" size="icon" onClick={() => openEdit(t)}>
                    <Pencil className="w-4 h-4" />
                  </Button>
                  <Button variant="outline" size="icon" onClick={() => openDuplicate(t)} title="Duplicate">
                    <Copy className="w-4 h-4" />
                  </Button>
                  <Button variant="outline" size="icon" className="text-red-500 hover:text-red-600" onClick={() => deleteMutation.mutate(t.id)}>
                    <Trash2 className="w-4 h-4" />
                  </Button>
                </div>
              </CardContent>
            </Card>
          ))}
        </div>
        {totalPages > 1 && (
          <div className="flex items-center justify-between">
            <p className="text-xs text-slate-500">Page {page} of {totalPages}</p>
            <div className="flex gap-2">
              <Button variant="outline" size="sm" onClick={() => setPage(p => Math.max(1, p - 1))} disabled={page === 1}>Previous</Button>
              <Button variant="outline" size="sm" onClick={() => setPage(p => Math.min(totalPages, p + 1))} disabled={page === totalPages}>Next</Button>
            </div>
          </div>
        )}
        </>
      )}

      <TemplateDialog
        open={dialogOpen}
        onClose={() => setDialogOpen(false)}
        initial={editing}
        group={groupTab}
        onSave={(data) => saveMutation.mutate(data)}
        saving={saveMutation.isPending}
        auditCategories={auditCategories}
        existingTitles={templates.filter(t => !editing || t.id !== editing.id).map(t => t.title.toLowerCase())}
        brands={brands}
        stores={stores}
      />
    </div>
  );
}

function TemplateDialog({ open, onClose, initial, group, onSave, saving, auditCategories, existingTitles, brands, stores }) {
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [sections, setSections] = useState([]);
  const [storeRestrictions, setStoreRestrictions] = useState([]); // [{brand_id, brand_name, store_id, store_name}]
  const [addBrandId, setAddBrandId] = useState('');
  const [addStoreIds, setAddStoreIds] = useState([]);
  const [hasTimeRestriction, setHasTimeRestriction] = useState(false);
  const [availableFromTime, setAvailableFromTime] = useState('06:00');
  const [availableToTime, setAvailableToTime] = useState('17:00');
  const [activeTicket, setActiveTicket] = useState(false);
  const [templateGroup, setTemplateGroup] = useState(group);
  const [checklistCategory, setChecklistCategory] = useState('store_audit');
  const [passThreshold, setPassThreshold] = useState(75);
  const [requiresAuditType, setRequiresAuditType] = useState(false);
  const [requiresVisitNumber, setRequiresVisitNumber] = useState(false);
  const [requiresCommitmentDate, setRequiresCommitmentDate] = useState(false);
  const [requiresDepartment, setRequiresDepartment] = useState(false);
  const [supportsExcelImport, setSupportsExcelImport] = useState(false);
  // The Audit Types this checklist offers: its own list (set by SQL), or
  // the usual ones for its category.
  const editorAuditTypes = auditTypeOptions({ ...initial, checklist_category: checklistCategory });

  React.useEffect(() => {
    if (open) {
      setTitle(initial?.title || '');
      setDescription(initial?.description || '');
      setSections(initial?.sections ? JSON.parse(JSON.stringify(initial.sections)) : []);
      setTemplateGroup(initial ? normalizeGroup(initial.template_group) : group);
      setChecklistCategory(normalizeChecklistCategory(initial?.checklist_category));
      setHasTimeRestriction(!!initial?.has_time_restriction);
      setAvailableFromTime(initial?.available_from_time || '06:00');
      setAvailableToTime(initial?.available_to_time || '17:00');
      setActiveTicket(!!initial?.active_ticket);
      setPassThreshold(initial?.pass_threshold ?? 75);
      setRequiresAuditType(!!initial?.requires_audit_type);
      setRequiresVisitNumber(!!initial?.requires_visit_number);
      setRequiresCommitmentDate(!!initial?.requires_commitment_date);
      setRequiresDepartment(!!initial?.requires_department);
      setSupportsExcelImport(!!initial?.supports_excel_import);
      // Load existing restrictions — support both new array format and legacy single store
      if (initial?.store_restrictions?.length) {
        setStoreRestrictions(initial.store_restrictions);
      } else if (initial?.store_id) {
        setStoreRestrictions([{ brand_id: initial.brand_id || '', brand_name: initial.brand_name || '', store_id: initial.store_id, store_name: initial.store_name || '' }]);
      } else {
        setStoreRestrictions([]);
      }
      setAddBrandId('');
      setAddStoreIds([]);
    }
  }, [open, initial]);

  const addFilteredStores = stores.filter(s => s.brand_id === addBrandId && !storeRestrictions.some(r => r.store_id === s.id));

  const addRestriction = () => {
    if (addStoreIds.length === 0) return;
    const brand = brands.find(b => b.id === addBrandId);
    const toAdd = addFilteredStores.filter(s => addStoreIds.includes(s.id));
    if (toAdd.length === 0) return;
    setStoreRestrictions(prev => {
      const next = [...prev];
      toAdd.forEach(store => {
        if (!next.some(r => r.store_id === store.id)) {
          next.push({
            brand_id: brand?.id || '',
            brand_name: brand?.brand_name || '',
            store_id: store.id,
            store_name: store.store_name,
          });
        }
      });
      return next;
    });
    setAddBrandId('');
    setAddStoreIds([]);
  };

  const removeRestriction = (storeId) => {
    setStoreRestrictions(prev => prev.filter(r => r.store_id !== storeId));
  };

  const addSection = () => {
    setSections(s => [...s, { id: genId(), title: '', items: [] }]);
  };

  const matchedPreset = TITLE_PRESETS[title];

  const loadTitlePreset = () => {
    if (!matchedPreset) return;
    if (sections.length > 0 && !window.confirm(`This replaces the current sections with the ${matchedPreset.title} preset. Continue?`)) return;
    setDescription(matchedPreset.description);
    setSections(JSON.parse(JSON.stringify(matchedPreset.sections)));
  };

  const updateSection = (idx, field, val) => {
    setSections(s => s.map((sec, i) => i === idx ? { ...sec, [field]: val } : sec));
  };

  const removeSection = (idx) => {
    setSections(s => s.filter((_, i) => i !== idx));
  };

  const addItem = (secIdx) => {
    setSections(s => s.map((sec, i) =>
      i === secIdx ? { ...sec, items: [...(sec.items || []), { id: genId(), label: '', photo_required: false }] } : sec
    ));
  };

  const updateItem = (secIdx, itemIdx, val) => {
    setSections(s => s.map((sec, i) =>
      i === secIdx
        ? { ...sec, items: sec.items.map((it, j) => j === itemIdx ? { ...it, label: val } : it) }
        : sec
    ));
  };

  const toggleItemPhoto = (secIdx, itemIdx) => {
    setSections(s => s.map((sec, i) =>
      i === secIdx
        ? { ...sec, items: sec.items.map((it, j) => j === itemIdx ? { ...it, photo_required: !it.photo_required } : it) }
        : sec
    ));
  };

  // Point-weighted checklists (e.g. Mayon's housekeeping walkthrough) score
  // by summing each item's pts instead of counting items equally. Blank/1
  // behaves exactly like every other checklist, so this is opt-in per item.
  const updateItemPts = (secIdx, itemIdx, val) => {
    const pts = val === '' ? undefined : Number(val);
    setSections(s => s.map((sec, i) =>
      i === secIdx
        ? { ...sec, items: sec.items.map((it, j) => j === itemIdx ? { ...it, pts } : it) }
        : sec
    ));
  };

  const removeItem = (secIdx, itemIdx) => {
    setSections(s => s.map((sec, i) =>
      i === secIdx ? { ...sec, items: sec.items.filter((_, j) => j !== itemIdx) } : sec
    ));
  };

  // Sections are dragged as a whole list; items are dragged within their own
  // section's list only — a drop into a different section's droppableId is
  // ignored rather than moving the item across sections.
  const onDragEnd = (result) => {
    const { source, destination, type } = result;
    if (!destination || source.index === destination.index && source.droppableId === destination.droppableId) return;

    if (type === 'SECTION') {
      setSections(s => {
        const arr = [...s];
        const [moved] = arr.splice(source.index, 1);
        arr.splice(destination.index, 0, moved);
        return arr;
      });
      return;
    }

    if (type === 'ITEM') {
      if (source.droppableId !== destination.droppableId) return;
      const secId = source.droppableId.replace('items-', '');
      setSections(s => s.map(sec => {
        if (sec.id !== secId) return sec;
        const items = [...(sec.items || [])];
        const [moved] = items.splice(source.index, 1);
        items.splice(destination.index, 0, moved);
        return { ...sec, items };
      }));
    }
  };

  const handleSave = () => {
    if (!title.trim()) return;
    // For backward compat: store the first restriction in legacy fields too
    const first = storeRestrictions[0];
    onSave({
      title: title.trim(),
      description: description.trim(),
      sections,
      is_active: initial?.is_active ?? true,
      template_group: templateGroup,
      checklist_category: checklistCategory,
      active_ticket: activeTicket,
      // Blank falls back to 75; 0 is kept — it marks a checklist that isn't
      // graded pass/fail (its result shows N/A).
      pass_threshold: passThreshold === '' || !Number.isFinite(Number(passThreshold)) ? 75 : Number(passThreshold),
      requires_audit_type: requiresAuditType,
      requires_visit_number: requiresVisitNumber,
      requires_commitment_date: requiresCommitmentDate,
      requires_department: requiresDepartment,
      supports_excel_import: supportsExcelImport,
      has_time_restriction: hasTimeRestriction,
      available_from_time: hasTimeRestriction ? availableFromTime : '',
      available_to_time: hasTimeRestriction ? availableToTime : '',
      store_restrictions: storeRestrictions,
      // legacy fields — keep first entry for anything reading the old schema
      brand_id: first?.brand_id || '',
      brand_name: first?.brand_name || '',
      store_id: first?.store_id || '',
      store_name: first?.store_name || '',
    });
  };

  return (
    <Dialog open={open} onOpenChange={onClose}>
      {/*
        The drag handles below rely on @hello-pangea/dnd, which positions the
        dragged clone with `position: fixed` relative to the viewport. The
        default DialogContent centers itself with a CSS `transform`
        (translate-x/y -50%), and a `transform` on an ancestor creates a new
        containing block for fixed-position descendants — that would offset
        the dragged item away from the cursor. Overriding the position here
        (fixed inset + margin: auto, no transform) keeps the same centered
        look without breaking drag positioning.
      */}
      <DialogContent
        className="max-w-3xl max-h-[90vh] overflow-y-auto !left-0 !top-0 !right-0 !bottom-0 !translate-x-0 !translate-y-0 !m-auto"
        style={{ transform: 'none' }}
      >
        <DialogHeader>
          <DialogTitle>{initial?.id ? 'Edit Audit Template' : 'New Audit Template'}</DialogTitle>
        </DialogHeader>

        <div className="space-y-4 mt-2">
          <div className="space-y-2">
            <label className="text-sm font-semibold text-slate-700">Title *</label>
            {auditCategories.length > 0 ? (
              <>
                <Select value={title} onValueChange={setTitle}>
                  <SelectTrigger>
                    <SelectValue placeholder="Select a category as title..." />
                  </SelectTrigger>
                  <SelectContent>
                    {auditCategories.map(c => {
                      const alreadyUsed = existingTitles.includes(c.name.toLowerCase());
                      return (
                        <SelectItem key={c.id} value={c.name} disabled={alreadyUsed}>
                          {c.name}{alreadyUsed ? ' (already added)' : ''}
                        </SelectItem>
                      );
                    })}
                  </SelectContent>
                </Select>
              </>
            ) : (
              <Input placeholder="e.g. Product Quality Audit" value={title} onChange={e => setTitle(e.target.value)} />
            )}
          </div>
          <div className="space-y-2">
            <label className="text-sm font-semibold text-slate-700">Description</label>
            <Textarea placeholder="Short description..." value={description} onChange={e => setDescription(e.target.value)} rows={2} />
          </div>

          <div className="space-y-2">
            <label className="text-sm font-semibold text-slate-700">Brand Tab</label>
            <Select value={templateGroup} onValueChange={setTemplateGroup}>
              <SelectTrigger className="w-64">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {TEMPLATE_GROUPS.map(g => (
                  <SelectItem key={g.value} value={g.value}>{g.label}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          <div className="space-y-2">
            <label className="text-sm font-semibold text-slate-700">Checklist Category</label>
            <p className="text-xs text-slate-500">Which Conduct Audit tab this checklist appears under — separate from Brand Tab above, which only organizes this admin screen.</p>
            <Select value={checklistCategory} onValueChange={setChecklistCategory}>
              <SelectTrigger className="w-64">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {CHECKLIST_CATEGORIES.map(c => (
                  <SelectItem key={c.value} value={c.value}>{c.label}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          {/* Store restrictions — optional, multiple */}
          <div className="space-y-2">
            <label className="text-sm font-semibold text-slate-700">Store Restrictions <span className="text-slate-400 font-normal">(optional)</span></label>
            <p className="text-xs text-slate-500">If any stores are added, only users from those stores can see this template. Leave empty to make it visible to all QA users.</p>

            {/* Existing restrictions */}
            {storeRestrictions.length > 0 && (
              <div className="flex flex-wrap gap-2 mt-1">
                {storeRestrictions.map(r => (
                  <div key={r.store_id} className="flex items-center gap-1.5 bg-blue-50 border border-blue-200 rounded-full px-3 py-1 text-xs font-medium text-blue-800">
                    🏪 {r.brand_name} — {r.store_name}
                    <button onClick={() => removeRestriction(r.store_id)} className="ml-1 text-blue-400 hover:text-red-500 font-bold leading-none">✕</button>
                  </div>
                ))}
              </div>
            )}

            {/* Add a new restriction */}
            <div className="flex items-center gap-2 flex-wrap">
              <Select value={addBrandId} onValueChange={(val) => { setAddBrandId(val); setAddStoreIds([]); }}>
                <SelectTrigger className="w-44 h-9">
                  <SelectValue placeholder="Brand..." />
                </SelectTrigger>
                <SelectContent>
                  {brands.map(b => (
                    <SelectItem key={b.id} value={b.id}>{b.brand_name}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <StoreMultiSelect
                stores={addFilteredStores}
                selected={addStoreIds}
                onChange={setAddStoreIds}
                disabled={!addBrandId}
                placeholder={addBrandId ? "Store..." : "Select brand first"}
              />
              <Button variant="outline" size="sm" onClick={addRestriction} disabled={addStoreIds.length === 0} className="h-9 gap-1">
                <Plus className="w-3.5 h-3.5" /> Add{addStoreIds.length > 1 ? ` (${addStoreIds.length})` : ''}
              </Button>
            </div>
          </div>

          {/* Time restriction */}
          <div className="space-y-2">
            <label className="flex items-center gap-2 cursor-pointer">
              <Switch checked={hasTimeRestriction} onCheckedChange={setHasTimeRestriction} />
              <span className="text-sm font-semibold text-slate-700">Time Restriction <span className="text-slate-400 font-normal">(optional)</span></span>
            </label>
            <p className="text-xs text-slate-500">Only allow this audit to be started within a daily time window. Leave off to allow anytime.</p>
            {hasTimeRestriction && (
              <div className="flex items-center gap-2">
                <input
                  type="time"
                  value={availableFromTime}
                  onChange={e => setAvailableFromTime(e.target.value)}
                  className="border border-slate-300 rounded-md px-2 py-1.5 text-sm text-slate-700 focus:outline-none focus:border-[#1fd655]"
                />
                <span className="text-slate-400 text-sm">to</span>
                <input
                  type="time"
                  value={availableToTime}
                  onChange={e => setAvailableToTime(e.target.value)}
                  className="border border-slate-300 rounded-md px-2 py-1.5 text-sm text-slate-700 focus:outline-none focus:border-[#1fd655]"
                />
                {availableToTime < availableFromTime && (
                  <span className="text-xs text-amber-600 font-medium">(ends next day)</span>
                )}
              </div>
            )}
          </div>

          {/* Active Ticket — auto-create ticket on NO */}
          <div className="space-y-2">
            <label className="flex items-center gap-2 cursor-pointer">
              <Switch checked={activeTicket} onCheckedChange={setActiveTicket} />
              <span className="text-sm font-semibold text-slate-700">Active Ticket <span className="text-slate-400 font-normal">(optional)</span></span>
            </label>
            <p className="text-xs text-slate-500">When enabled, submitting this audit with any NO answer automatically creates a ticket routed to the handling department head. YES/N/A-only submissions create no ticket.</p>
          </div>

          {/* Pass Threshold — decides PASS/FAIL for this checklist (0 = not graded, shows N/A) */}
          <div className="space-y-2">
            <label className="text-sm font-semibold text-slate-700">Pass Threshold (%)</label>
            <Input
              type="number"
              min={0}
              max={100}
              value={passThreshold}
              onChange={e => setPassThreshold(e.target.value)}
              className="w-32"
            />
            <p className="text-xs text-slate-500">The minimum average score a store must hit on this QA checklist to be marked PASS. Defaults to 75%. Store checklists always pass at 95%, whatever is set here. Set it to 0 for a checklist that isn't graded pass/fail — its result then shows N/A.</p>
          </div>

          {/* Audit Type — recorded per submission. Which types a checklist
              offers is set by SQL (audit_type_options), not here. */}
          <div className="space-y-2">
            <label className="flex items-center gap-2 cursor-pointer">
              <Switch checked={requiresAuditType} onCheckedChange={setRequiresAuditType} />
              <span className="text-sm font-semibold text-slate-700">Ask Audit Type <span className="text-slate-400 font-normal">(optional)</span></span>
            </label>
            <p className="text-xs text-slate-500">
              When enabled, whoever conducts this audit must pick an Audit Type before submitting —{' '}
              {listWithOr(editorAuditTypes.map(auditTypeLabel))}.
              {editorAuditTypes.includes(WALKTHROUGH) && ' A Walkthrough has one note per section instead of the items, and is kept off the dashboards.'}
            </p>
          </div>

          {/* Visits — First / Second visit, recorded per submission */}
          <div className="space-y-2">
            <label className="flex items-center gap-2 cursor-pointer">
              <Switch checked={requiresVisitNumber} onCheckedChange={setRequiresVisitNumber} />
              <span className="text-sm font-semibold text-slate-700">Ask Visit Number <span className="text-slate-400 font-normal">(optional)</span></span>
            </label>
            <p className="text-xs text-slate-500">When enabled, whoever conducts this audit must pick First Visit or Second Visit before submitting.</p>
          </div>

          {/* Commitment Date — resolution-by date for any nonconformities, recorded per submission */}
          <div className="space-y-2">
            <label className="flex items-center gap-2 cursor-pointer">
              <Switch checked={requiresCommitmentDate} onCheckedChange={setRequiresCommitmentDate} />
              <span className="text-sm font-semibold text-slate-700">Ask Commitment Date <span className="text-slate-400 font-normal">(optional)</span></span>
            </label>
            <p className="text-xs text-slate-500">When enabled, a date field is shown for committing to a fix-by date — not required to submit.</p>
          </div>

          {/* Department — a flat Department picker in place of the brand/store cascade */}
          <div className="space-y-2">
            <label className="flex items-center gap-2 cursor-pointer">
              <Switch checked={requiresDepartment} onCheckedChange={setRequiresDepartment} />
              <span className="text-sm font-semibold text-slate-700">Ask Department <span className="text-slate-400 font-normal">(optional)</span></span>
            </label>
            <p className="text-xs text-slate-500">For checklists that audit a department rather than a store (e.g. 5S Housekeeping) — replaces the Brand/Store picker with a Department dropdown, and leave Store Restrictions empty.</p>
          </div>

          {/* Excel import — for externally-completed reports (e.g. Mystery Shopper) that get transcribed in rather than filled out live */}
          <div className="space-y-2">
            <label className="flex items-center gap-2 cursor-pointer">
              <Switch checked={supportsExcelImport} onCheckedChange={setSupportsExcelImport} />
              <span className="text-sm font-semibold text-slate-700">Allow Excel Import <span className="text-slate-400 font-normal">(optional)</span></span>
            </label>
            <p className="text-xs text-slate-500">Adds an "Import" option in Conduct Audit to pre-fill answers from an already-completed copy of this checklist, matched by item text — for reports filled out outside the system (e.g. a Mystery Shopper who doesn't get a login).</p>
          </div>

          <div className="space-y-3">
            <div className="flex items-center justify-between">
              <label className="text-sm font-semibold text-slate-700">Sections</label>
              <div className="flex items-center gap-2">
                {!initial?.id && matchedPreset && (
                  <Button variant="outline" size="sm" onClick={loadTitlePreset} className="gap-1 text-purple-700 border-purple-200 hover:bg-purple-50">
                    <Sparkles className="w-3.5 h-3.5" /> Load {matchedPreset.title} Preset
                  </Button>
                )}
                <Button variant="outline" size="sm" onClick={addSection} className="gap-1">
                  <Plus className="w-3.5 h-3.5" /> Add Section
                </Button>
              </div>
            </div>

            <DragDropContext onDragEnd={onDragEnd}>
              <Droppable droppableId="sections" type="SECTION">
                {(sectionsDrop) => (
                  <div ref={sectionsDrop.innerRef} {...sectionsDrop.droppableProps} className="space-y-3">
                    {sections.map((sec, secIdx) => (
                      <Draggable key={sec.id} draggableId={sec.id} index={secIdx}>
                        {(sectionDrag) => (
                          <Card ref={sectionDrag.innerRef} {...sectionDrag.draggableProps} className="border-2 border-slate-200">
                            <CardContent className="p-4 space-y-3">
                              <div className="flex items-center gap-2">
                                <span {...sectionDrag.dragHandleProps} className="cursor-grab text-slate-300 hover:text-slate-500 flex-shrink-0" title="Drag to reorder section">
                                  <GripVertical className="w-4 h-4" />
                                </span>
                                <Input
                                  placeholder={`Section title (e.g. A.1 PRODUCT QUALITY)`}
                                  value={sec.title}
                                  onChange={e => updateSection(secIdx, 'title', e.target.value)}
                                  className="font-semibold"
                                />
                                <Button variant="ghost" size="icon" className="text-red-400 hover:text-red-600 flex-shrink-0" onClick={() => removeSection(secIdx)}>
                                  <Trash2 className="w-4 h-4" />
                                </Button>
                              </div>
                              <Input
                                placeholder="Persons in charge (optional)"
                                value={sec.persons_in_charge || ''}
                                onChange={e => updateSection(secIdx, 'persons_in_charge', e.target.value)}
                                className="text-xs text-slate-500 h-8"
                              />

                              <Droppable droppableId={`items-${sec.id}`} type="ITEM">
                                {(itemsDrop) => (
                                  <div ref={itemsDrop.innerRef} {...itemsDrop.droppableProps} className="space-y-2 pl-2">
                                    {(sec.items || []).map((item, itemIdx) => (
                                      <Draggable key={item.id} draggableId={item.id} index={itemIdx}>
                                        {(itemDrag) => (
                                          <div ref={itemDrag.innerRef} {...itemDrag.draggableProps} className="flex items-center gap-2">
                                            <span {...itemDrag.dragHandleProps} className="cursor-grab text-slate-300 hover:text-slate-500 flex-shrink-0" title="Drag to reorder item">
                                              <GripVertical className="w-3.5 h-3.5" />
                                            </span>
                                            <span className="text-xs text-slate-400 w-5">{itemIdx + 1}.</span>
                                            <Input
                                              placeholder="Checklist item..."
                                              value={item.label}
                                              onChange={e => updateItem(secIdx, itemIdx, e.target.value)}
                                              className="h-8 text-sm"
                                            />
                                            <Input
                                              type="number"
                                              min="1"
                                              placeholder="pts"
                                              value={item.pts ?? ''}
                                              onChange={e => updateItemPts(secIdx, itemIdx, e.target.value)}
                                              title="Points this item is worth (blank = 1, equal-weight)"
                                              className="h-8 w-14 text-xs text-center flex-shrink-0"
                                            />
                                            <label className="flex items-center gap-1.5 flex-shrink-0 cursor-pointer">
                                              <Switch checked={!!item.photo_required} onCheckedChange={() => toggleItemPhoto(secIdx, itemIdx)} className="scale-90" />
                                              <span className="text-xs text-slate-500 whitespace-nowrap">Photo</span>
                                            </label>
                                            <Button variant="ghost" size="icon" className="text-red-400 hover:text-red-600 h-8 w-8 flex-shrink-0" onClick={() => removeItem(secIdx, itemIdx)}>
                                              <Trash2 className="w-3.5 h-3.5" />
                                            </Button>
                                          </div>
                                        )}
                                      </Draggable>
                                    ))}
                                    {itemsDrop.placeholder}
                                    <Button variant="ghost" size="sm" className="text-[#1fd655] gap-1 h-7 text-xs" onClick={() => addItem(secIdx)}>
                                      <Plus className="w-3 h-3" /> Add Item
                                    </Button>
                                  </div>
                                )}
                              </Droppable>
                            </CardContent>
                          </Card>
                        )}
                      </Draggable>
                    ))}
                    {sectionsDrop.placeholder}
                  </div>
                )}
              </Droppable>
            </DragDropContext>

            {sections.length === 0 && (
              <p className="text-sm text-slate-400 text-center py-4 border-2 border-dashed border-slate-200 rounded-lg">
                No sections yet. Add a section to build your checklist.
              </p>
            )}
          </div>

          <div className="flex justify-end gap-3 pt-2">
            <Button variant="outline" onClick={onClose}>Cancel</Button>
            <Button onClick={handleSave} disabled={!title.trim() || saving} className="bg-[#1fd655] hover:bg-[#1bc14c] text-slate-900 font-semibold">
              {saving ? 'Saving...' : 'Save Template'}
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}