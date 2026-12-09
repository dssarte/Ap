import React, { useEffect, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { base44 } from '@/api/base44Client';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { useToast } from '@/components/ui/use-toast';
import PhotoThumb from '@/components/audit/PhotoThumb';
import { CaparStatusBadge } from '@/components/capar/CaparList';
import { compressImage } from '@/lib/compressImage';
import { downloadCaparPdf } from '@/lib/generateCaparPdf';
import {
  HISTORY_LABELS,
  MAX_EVIDENCE_PHOTOS,
  STORE_FIELDS,
  caparActionFor,
  caparRole,
  findingText,
  formatCaparDay,
  isCaparOverdue,
  isStoreRowComplete,
  storeAnswers,
  verifiedByText,
} from '@/lib/capar';
import { formatPHDateTime } from '@/lib/dateUtils';
import { formatScore } from '@/lib/auditScore';
import { AlertTriangle, ArrowLeft, CheckCircle2, Download, ImagePlus, Loader2, RotateCcw, Save, Send, X } from 'lucide-react';

const FIELD = Object.fromEntries(STORE_FIELDS.map(field => [field.key, field]));

// The store's columns, grouped the way the template groups them.
const FIELD_GROUPS = [
  { title: null, keys: ['root_cause'] },
  { title: 'Immediate action', keys: ['corrective_action', 'evidence_photos', 'date_corrected'] },
  { title: 'Corrective action plan', keys: ['preventive_action', 'implementation_date', 'responsible_person'] },
];

const TURN_HELP = {
  store: {
    title: 'Your turn: answer this CAPAR',
    text: 'For each NCF, write why it happened, what you did to fix it and when, and how you will stop it from happening again. Photos are optional. Save as you go, then send it to your AM/OM when every NCF is done.',
  },
  verifier: {
    title: 'Your turn: verify the store’s actions',
    text: 'Check what the store did and write the result of your verification for each NCF, then send it to QA. If something needs redoing, return it to the store with a reason.',
  },
  qa: {
    title: 'Your turn: check this CAPAR',
    text: 'Review the store’s actions and the AM/OM’s verification. Close it when it’s acceptable, or return it to the store with a reason.',
  },
};

const WAITING_TEXT = {
  with_store: 'Waiting for the store to answer.',
  with_verifier: 'Waiting for the store’s AM/OM to verify.',
  with_qa: 'Waiting for QA to check.',
};

// What someone sees when it isn't their turn.
function waitingText(capar, role) {
  const base = WAITING_TEXT[capar.status] || '';
  if (role === 'store') return `${base} You’ll get a notification if it comes back to you, and when it’s closed.`;
  if (role) return `${base} You’ll get a notification when it’s your turn.`;
  return base;
}

const REASON_NOTE = { label: 'Reason', required: true, placeholder: 'What should the store fix?' };

const DIALOGS = {
  store_submit: {
    title: 'Send to your AM/OM?',
    description: 'You can’t change your answers after sending, unless the AM/OM or QA returns it to you.',
    confirm: 'Send to AM/OM',
    icon: Send,
  },
  verifier_submit: {
    title: 'Send to QA?',
    description: 'QA checks your verification next, then closes the CAPAR or returns it to the store.',
    confirm: 'Verify and send to QA',
    icon: Send,
  },
  verifier_return: {
    title: 'Return to the store?',
    description: 'The store gets it back to redo. Your verification notes so far are kept.',
    confirm: 'Return to store',
    icon: RotateCcw,
    note: REASON_NOTE,
  },
  qa_return: {
    title: 'Return to the store?',
    description: 'It goes back to the store, then to the AM/OM, then to you again.',
    confirm: 'Return to store',
    icon: RotateCcw,
    note: REASON_NOTE,
  },
  qa_close: {
    title: 'Close this CAPAR?',
    description: 'This accepts the corrective actions. The store and the AM/OM are notified.',
    confirm: 'Close CAPAR',
    icon: CheckCircle2,
    note: { label: 'Remarks (optional)', required: false, placeholder: 'Remarks for the form' },
  },
};

const blank = (value) => (Array.isArray(value) ? value.length === 0 : String(value ?? '').trim() === '');

function Detail({ label, children }) {
  return (
    <div className="min-w-0">
      <dt className="text-xs font-medium uppercase tracking-wide text-slate-400">{label}</dt>
      <dd className="mt-0.5 break-words text-sm text-slate-800">{children || '—'}</dd>
    </div>
  );
}

function ReadOnlyValue({ field, value }) {
  if (field.type === 'photos') {
    const photos = Array.isArray(value) ? value : [];
    if (!photos.length) return <p className="text-sm italic text-slate-400">No photo</p>;
    return (
      <div className="flex flex-wrap gap-2">
        {photos.map(url => <PhotoThumb key={url} url={url} alt="Photo of evidence" className="h-20 w-20 rounded-md border border-slate-200 object-cover" />)}
      </div>
    );
  }
  if (blank(value)) return <p className="text-sm italic text-slate-400">Not filled in yet</p>;
  return <p className="whitespace-pre-wrap break-words text-sm text-slate-800">{field.type === 'date' ? formatCaparDay(value) : value}</p>;
}

/**
 * One CAPAR: QA's findings and, per NCF, the store's columns, the AM/OM's
 * verification and QA's decision. Whoever's turn it is can fill in their
 * part here; everyone else reads it. Every step goes through the
 * database, which checks the same rules again.
 */
export default function CaparForm({ capar, user, onBack, backLabel = 'All CAPARs' }) {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const role = caparRole(user, capar);
  const action = caparActionFor(user, capar);

  const [rows, setRows] = useState(() => (Array.isArray(capar.items) ? capar.items : []));
  const [dirty, setDirty] = useState(false);
  const [showMissing, setShowMissing] = useState(false);
  const [busy, setBusy] = useState(null);
  const [uploadingNo, setUploadingNo] = useState(null);
  const [dialog, setDialog] = useState(null);
  const [note, setNote] = useState('');
  const [downloading, setDownloading] = useState(false);

  // Back to the saved copy whenever the CAPAR changes on the server.
  useEffect(() => {
    setRows(Array.isArray(capar.items) ? capar.items : []);
    setDirty(false);
    setShowMissing(false);
  }, [capar]);

  // Unsaved answers: ask before the tab closes or reloads.
  useEffect(() => {
    if (!dirty) return undefined;
    const warn = (event) => { event.preventDefault(); event.returnValue = ''; };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);

  const canEditStore = action === 'store';
  const canEditResults = action === 'verifier';
  const locked = !!busy;
  const storeDone = rows.filter(isStoreRowComplete).length;
  const resultsDone = rows.filter(row => !blank(row.verification_result)).length;
  const lastReturn = capar.status === 'with_store' ? capar.last_return : null;
  const verified = ['with_qa', 'closed'].includes(capar.status) && !!capar.verified_by_name;
  const history = Array.isArray(capar.history) ? capar.history : [];

  const setField = (no, key, value) => {
    setRows(prev => prev.map(row => (row.no === no ? { ...row, [key]: value } : row)));
    setDirty(true);
  };

  const addPhotos = async (row, files) => {
    if (!files.length) return;
    const room = MAX_EVIDENCE_PHOTOS - (row.evidence_photos || []).length;
    if (room <= 0) {
      toast({ title: `Up to ${MAX_EVIDENCE_PHOTOS} photos per NCF`, variant: 'destructive' });
      return;
    }
    setUploadingNo(row.no);
    try {
      // One at a time; each is kept as soon as it's up, so a failure
      // partway through doesn't lose the ones before it.
      for (const file of files.slice(0, room)) {
        const { file_url } = await base44.integrations.Core.UploadFile({ file: await compressImage(file) });
        if (!file_url) throw new Error('The photo upload did not return a link.');
        setRows(prev => prev.map(r => (r.no === row.no
          ? { ...r, evidence_photos: [...(r.evidence_photos || []), file_url].slice(0, MAX_EVIDENCE_PHOTOS) }
          : r)));
        setDirty(true);
      }
      if (files.length > room) {
        toast({ title: `Only ${room} photo${room === 1 ? '' : 's'} added`, description: `Each NCF takes up to ${MAX_EVIDENCE_PHOTOS} photos.` });
      }
    } catch (error) {
      toast({ title: 'Photo upload failed', description: error?.message || 'Please try again.', variant: 'destructive' });
    } finally {
      setUploadingNo(null);
    }
  };

  const removePhoto = (no, url) => {
    setRows(prev => prev.map(row => (row.no === no
      ? { ...row, evidence_photos: (row.evidence_photos || []).filter(photo => photo !== url) }
      : row)));
    setDirty(true);
  };

  const applyUpdate = (updated) => {
    if (updated?.id) queryClient.setQueryData(['capar', updated.id], updated);
    queryClient.invalidateQueries({ queryKey: ['capar-queue'] });
    queryClient.invalidateQueries({ queryKey: ['capars'] });
  };

  // Runs one step; true when it went through. Errors show the database's
  // own message, which says what's missing.
  const run = async (key, task, success, failureTitle = 'Couldn’t save') => {
    setBusy(key);
    try {
      applyUpdate(await task());
      if (success) toast(success);
      return true;
    } catch (error) {
      toast({ title: failureTitle, description: error?.message || 'Please try again.', variant: 'destructive' });
      return false;
    } finally {
      setBusy(null);
    }
  };

  const verifierResults = () => rows.map(row => ({ no: row.no, verification_result: String(row.verification_result ?? '') }));

  const flagBlanks = (numbers, message) => {
    setShowMissing(true);
    toast({ title: 'Some answers are missing', description: `${message} Still blank: NCF ${numbers.join(', ')}.`, variant: 'destructive' });
    document.getElementById(`capar-ncf-${numbers[0]}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };

  const openDialog = (kind) => {
    setNote('');
    setDialog(kind);
  };

  const askStoreSubmit = () => {
    const missing = rows.filter(row => !isStoreRowComplete(row)).map(row => row.no);
    if (missing.length) return flagBlanks(missing, 'Fill in every column; only the photo can stay empty.');
    return openDialog('store_submit');
  };

  const askVerifierSubmit = () => {
    const missing = rows.filter(row => blank(row.verification_result)).map(row => row.no);
    if (missing.length) return flagBlanks(missing, 'Write the result of verification for every NCF.');
    return openDialog('verifier_submit');
  };

  const saveProgress = () => (canEditStore
    ? run('save', () => base44.capar.saveStore(capar.id, storeAnswers(rows), false), { title: 'Progress saved' })
    : run('save', () => base44.capar.verifierAct(capar.id, 'save', verifierResults()), { title: 'Progress saved' }));

  const confirmDialog = async () => {
    const text = note.trim();
    if (DIALOGS[dialog]?.note?.required && !text) {
      toast({ title: 'Write a reason first', variant: 'destructive' });
      return;
    }
    if (dialog === 'store_submit') {
      // Saved first, so the answers are kept even if sending is refused
      // (say no AM/OM is assigned yet); trying again wouldn't help then.
      const saved = await run('submit', () => base44.capar.saveStore(capar.id, storeAnswers(rows), false), null);
      if (!saved) return;
      await run('submit', () => base44.capar.saveStore(capar.id, storeAnswers(rows), true),
        { title: 'Sent to your AM/OM', description: 'They’ve been notified.' },
        'Not sent yet (your answers are saved)');
      setDialog(null);
      return;
    }
    let ok = false;
    if (dialog === 'verifier_submit') {
      ok = await run('submit', () => base44.capar.verifierAct(capar.id, 'submit', verifierResults()),
        { title: 'Sent to QA', description: 'QA has been notified.' });
    } else if (dialog === 'verifier_return') {
      ok = await run('return', () => base44.capar.verifierAct(capar.id, 'return', verifierResults(), text),
        { title: 'Returned to the store', description: 'The store has been notified.' });
    } else if (dialog === 'qa_return') {
      ok = await run('return', () => base44.capar.qaAct(capar.id, 'return', text),
        { title: 'Returned to the store', description: 'The store has been notified.' });
    } else if (dialog === 'qa_close') {
      ok = await run('close', () => base44.capar.qaAct(capar.id, 'close', text || null), { title: 'CAPAR closed' });
    }
    if (ok) setDialog(null);
  };

  const download = async () => {
    setDownloading(true);
    try {
      await downloadCaparPdf(capar);
    } catch (error) {
      toast({ title: 'Couldn’t make the PDF', description: error?.message || 'Please try again.', variant: 'destructive' });
    } finally {
      setDownloading(false);
    }
  };

  const goBack = () => {
    if (dirty && !window.confirm('You have unsaved answers. Leave without saving?')) return;
    onBack();
  };

  const auditee = [capar.auditee_name, capar.auditee_position].filter(Boolean).join(', ');
  const overdue = isCaparOverdue(capar);
  const help = action ? TURN_HELP[action] : null;
  const activeDialog = dialog ? DIALOGS[dialog] : null;
  const DialogIcon = activeDialog?.icon;

  const renderField = (row, key) => {
    const field = FIELD[key];
    const value = row[key];
    const missing = showMissing && !field.optional && blank(value);
    const id = `capar-${row.no}-${key}`;
    const wide = field.type === 'text' || field.type === 'photos';
    const fieldClass = missing ? 'border-red-400 focus-visible:ring-red-400' : '';

    return (
      <div key={key} className={wide ? 'sm:col-span-2' : ''}>
        <Label htmlFor={field.type === 'photos' ? undefined : id} className="mb-1.5 block text-sm font-medium text-slate-700">
          {field.label}
          {field.optional && canEditStore && <span className="ml-1 font-normal text-slate-400">(optional)</span>}
        </Label>
        {!canEditStore ? (
          <ReadOnlyValue field={field} value={value} />
        ) : field.type === 'photos' ? (
          <div className="flex flex-wrap items-center gap-2">
            {(value || []).map(url => (
              <div key={url} className="relative">
                <PhotoThumb url={url} alt="Photo of evidence" className="h-20 w-20 rounded-md border border-slate-200 object-cover" />
                <button
                  type="button"
                  onClick={() => removePhoto(row.no, url)}
                  disabled={locked}
                  className="absolute -right-2 -top-2 flex h-7 w-7 !min-h-0 items-center justify-center rounded-full bg-slate-900 text-white shadow hover:bg-red-600 disabled:opacity-50"
                  aria-label="Remove photo"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            ))}
            {(value || []).length < MAX_EVIDENCE_PHOTOS && (
              <label className={`flex h-20 w-20 cursor-pointer flex-col items-center justify-center gap-1 rounded-md border-2 border-dashed border-slate-300 text-xs text-slate-500 hover:border-[#1fd655] hover:text-slate-700 ${uploadingNo === row.no || locked ? 'pointer-events-none opacity-60' : ''}`}>
                {uploadingNo === row.no ? <Loader2 className="h-5 w-5 animate-spin" /> : <ImagePlus className="h-5 w-5" />}
                {uploadingNo === row.no ? 'Uploading' : 'Add photo'}
                <input
                  type="file"
                  accept="image/*"
                  multiple
                  className="sr-only"
                  disabled={uploadingNo !== null || locked}
                  onChange={(event) => {
                    const files = Array.from(event.target.files || []);
                    event.target.value = '';
                    addPhotos(row, files);
                  }}
                />
              </label>
            )}
          </div>
        ) : field.type === 'text' ? (
          <Textarea
            id={id}
            value={value || ''}
            onChange={event => setField(row.no, key, event.target.value)}
            placeholder={field.placeholder}
            maxLength={2000}
            rows={3}
            disabled={locked}
            className={fieldClass}
          />
        ) : (
          <Input
            id={id}
            type={field.type === 'date' ? 'date' : 'text'}
            value={value || ''}
            onChange={event => setField(row.no, key, event.target.value)}
            placeholder={field.placeholder}
            maxLength={field.type === 'date' ? undefined : 200}
            disabled={locked}
            className={fieldClass}
          />
        )}
        {missing && <p className="mt-1 text-xs font-medium text-red-600">Needed before sending</p>}
      </div>
    );
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Button variant="ghost" onClick={goBack} className="-ml-3 text-slate-600">
          <ArrowLeft className="mr-1.5 h-4 w-4" /> {backLabel}
        </Button>
        <Button variant="outline" onClick={download} disabled={downloading}>
          {downloading ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Download className="mr-2 h-4 w-4" />}
          Download PDF
        </Button>
      </div>

      <Card className="border-2 border-slate-200">
        <CardContent className="space-y-4 p-4 sm:p-6">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0">
              <p className="text-xs font-semibold uppercase tracking-wide text-slate-400">Corrective &amp; Preventive Action Report</p>
              <h2 className="mt-1 text-xl font-bold text-slate-900 sm:text-2xl">{capar.store_name}</h2>
              <p className="mt-0.5 text-sm text-slate-500">{capar.template_title}</p>
            </div>
            <CaparStatusBadge status={capar.status} className="text-sm" />
          </div>
          <dl className="grid grid-cols-2 gap-x-4 gap-y-3 sm:grid-cols-4">
            <Detail label="Audit date">{capar.audit_date ? formatPHDateTime(capar.audit_date) : ''}</Detail>
            <Detail label="Auditor">{capar.auditor_name || capar.auditor_email}</Detail>
            <Detail label="Score">
              <span className="font-semibold text-red-600">{formatScore(capar.score)}</span>
              <span className="text-slate-500"> · pass mark {formatScore(capar.pass_threshold)}</span>
            </Detail>
            <Detail label="NCFs">{String(capar.ncf_count ?? rows.length)}</Detail>
            <Detail label="Auditee">{auditee}</Detail>
            <Detail label="Due">
              {capar.due_date ? (
                <span className={overdue ? 'font-semibold text-red-600' : ''}>
                  {formatCaparDay(capar.due_date)}{overdue ? ' (overdue)' : ''}
                </span>
              ) : ''}
            </Detail>
            <Detail label="Store">{capar.store_label}</Detail>
            <Detail label="Verified by">{verified ? `${verifiedByText(capar)} · ${formatPHDateTime(capar.verified_at)}` : ''}</Detail>
          </dl>
        </CardContent>
      </Card>

      {lastReturn && (
        <div className="flex gap-3 rounded-xl border border-amber-300 bg-amber-50 p-4">
          <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-amber-600" />
          <div className="min-w-0 text-sm">
            <p className="font-semibold text-amber-900">
              Returned by {lastReturn.by_role === 'qa' ? 'QA' : 'the AM/OM'}
              {lastReturn.by_name ? ` (${lastReturn.by_name})` : ''}
              {lastReturn.at ? ` on ${formatPHDateTime(lastReturn.at)}` : ''}
            </p>
            <p className="mt-1 whitespace-pre-wrap break-words text-amber-900">{lastReturn.reason}</p>
          </div>
        </div>
      )}

      {help ? (
        <div className="rounded-xl border border-[#1fd655]/60 bg-[#1fd655]/10 p-4">
          <p className="font-semibold text-slate-900">{help.title}</p>
          <p className="mt-1 text-sm text-slate-700">{help.text}</p>
          {canEditStore && <p className="mt-2 text-sm font-medium text-slate-800">{storeDone} of {rows.length} NCF{rows.length === 1 ? '' : 's'} complete</p>}
          {canEditResults && <p className="mt-2 text-sm font-medium text-slate-800">{resultsDone} of {rows.length} verified</p>}
        </div>
      ) : capar.status === 'closed' ? (
        <div className="rounded-xl border border-emerald-200 bg-emerald-50 p-4 text-sm">
          <p className="font-semibold text-emerald-900">Closed by {capar.closed_by_name || 'QA'} on {formatPHDateTime(capar.closed_at)}</p>
          {capar.qa_remarks && <p className="mt-1 whitespace-pre-wrap break-words text-emerald-900">Remarks: {capar.qa_remarks}</p>}
        </div>
      ) : (
        <p className="rounded-xl border border-slate-200 bg-slate-50 px-4 py-3 text-sm text-slate-600">{waitingText(capar, role)}</p>
      )}

      {rows.map(row => {
        const qaPhotos = Array.isArray(row.qa_photos) ? row.qa_photos : [];
        const complete = isStoreRowComplete(row);
        const resultMissing = showMissing && canEditResults && blank(row.verification_result);
        return (
          <Card key={row.no} id={`capar-ncf-${row.no}`} className="scroll-mt-24 border-2 border-slate-200">
            <CardContent className="space-y-4 p-4 sm:p-6">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="min-w-0">
                  <p className="text-xs font-semibold uppercase tracking-wide text-slate-400">
                    NCF {row.no}{row.section ? ` · ${row.section}` : ''}
                  </p>
                  <p className="mt-1 whitespace-pre-wrap break-words font-semibold text-slate-900">{findingText(row)}</p>
                  {row.qa_note && row.item_label && <p className="mt-1 text-sm text-slate-500">Checklist item: {row.item_label}</p>}
                </div>
                {canEditStore && (
                  <span className={`inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-xs font-semibold ${complete ? 'bg-emerald-100 text-emerald-800' : 'bg-slate-100 text-slate-500'}`}>
                    {complete && <CheckCircle2 className="h-3.5 w-3.5" />}
                    {complete ? 'Complete' : 'To fill in'}
                  </span>
                )}
              </div>
              {qaPhotos.length > 0 && (
                <div className="flex flex-wrap gap-2">
                  {qaPhotos.map(url => <PhotoThumb key={url} url={url} alt="QA's photo" className="h-16 w-16 rounded-md border border-slate-200 object-cover" />)}
                </div>
              )}

              {FIELD_GROUPS.map(group => (
                <div key={group.keys[0]} className={group.title ? 'rounded-lg border border-slate-200 p-3 sm:p-4' : ''}>
                  {group.title && <p className="mb-3 text-xs font-semibold uppercase tracking-wide text-slate-500">{group.title}</p>}
                  <div className="grid gap-4 sm:grid-cols-2">
                    {group.keys.map(key => renderField(row, key))}
                  </div>
                </div>
              ))}

              {(canEditResults || !blank(row.verification_result)) && (
                <div className="rounded-lg border border-sky-200 bg-sky-50/60 p-3 sm:p-4">
                  <Label htmlFor={`capar-${row.no}-result`} className="mb-1.5 block text-sm font-medium text-slate-700">
                    Result of verification (AM/OM)
                  </Label>
                  {canEditResults ? (
                    <>
                      <Textarea
                        id={`capar-${row.no}-result`}
                        value={row.verification_result || ''}
                        onChange={event => setField(row.no, 'verification_result', event.target.value)}
                        placeholder="What did you see when you checked?"
                        maxLength={2000}
                        rows={3}
                        disabled={locked}
                        className={`bg-white ${resultMissing ? 'border-red-400 focus-visible:ring-red-400' : ''}`}
                      />
                      {resultMissing && <p className="mt-1 text-xs font-medium text-red-600">Needed before sending</p>}
                    </>
                  ) : (
                    <p className="whitespace-pre-wrap break-words text-sm text-slate-800">{row.verification_result}</p>
                  )}
                </div>
              )}
            </CardContent>
          </Card>
        );
      })}

      {history.length > 0 && (
        <Card className="border-2 border-slate-200">
          <CardContent className="p-4 sm:p-6">
            <p className="mb-3 text-sm font-semibold text-slate-900">History</p>
            <ol className="space-y-3">
              {history.map((entry, index) => (
                <li key={`${entry.at}-${index}`} className="flex gap-3 text-sm">
                  <span className="mt-1.5 h-2 w-2 shrink-0 rounded-full bg-slate-300" />
                  <span className="min-w-0">
                    <span className="font-medium text-slate-800">{HISTORY_LABELS[entry.action] || entry.action}</span>
                    <span className="text-slate-500"> · {entry.by_name || 'System'} · {formatPHDateTime(entry.at)}</span>
                    {entry.note && <span className="mt-0.5 block whitespace-pre-wrap break-words text-slate-600">“{entry.note}”</span>}
                  </span>
                </li>
              ))}
            </ol>
          </CardContent>
        </Card>
      )}

      {action && (
        <div className="sticky bottom-0 z-20 -mx-4 flex flex-col gap-2 border-t border-slate-200 bg-white/95 px-4 pb-[max(1rem,env(safe-area-inset-bottom))] pt-3 backdrop-blur sm:mx-0 sm:flex-row sm:flex-wrap sm:items-center sm:justify-end sm:rounded-xl sm:border sm:pb-3">
          {dirty && <span className="text-xs font-medium text-amber-700 sm:mr-auto">Unsaved changes</span>}
          {(canEditStore || canEditResults) && (
            <Button variant="outline" onClick={saveProgress} disabled={locked || uploadingNo !== null}>
              {busy === 'save' ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Save className="mr-2 h-4 w-4" />}
              Save progress
            </Button>
          )}
          {(canEditResults || action === 'qa') && (
            <Button variant="outline" onClick={() => openDialog(canEditResults ? 'verifier_return' : 'qa_return')} disabled={locked} className="border-amber-300 text-amber-800 hover:bg-amber-50">
              <RotateCcw className="mr-2 h-4 w-4" /> Return to store
            </Button>
          )}
          {canEditStore && (
            <Button onClick={askStoreSubmit} disabled={locked || uploadingNo !== null} className="bg-[#1fd655] text-slate-900 hover:bg-[#1bd64d]">
              <Send className="mr-2 h-4 w-4" /> Send to AM/OM
            </Button>
          )}
          {canEditResults && (
            <Button onClick={askVerifierSubmit} disabled={locked} className="bg-[#1fd655] text-slate-900 hover:bg-[#1bd64d]">
              <Send className="mr-2 h-4 w-4" /> Verify and send to QA
            </Button>
          )}
          {action === 'qa' && (
            <Button onClick={() => openDialog('qa_close')} disabled={locked} className="bg-[#1fd655] text-slate-900 hover:bg-[#1bd64d]">
              <CheckCircle2 className="mr-2 h-4 w-4" /> Close CAPAR
            </Button>
          )}
        </div>
      )}

      <Dialog open={!!activeDialog} onOpenChange={(open) => { if (!open && !busy) setDialog(null); }}>
        <DialogContent className="max-w-md" aria-describedby="capar-dialog-description">
          {activeDialog && (
            <>
              <DialogHeader>
                <DialogTitle>{activeDialog.title}</DialogTitle>
                <DialogDescription id="capar-dialog-description">{activeDialog.description}</DialogDescription>
              </DialogHeader>
              {activeDialog.note && (
                <div className="space-y-1.5">
                  <Label htmlFor="capar-dialog-note">{activeDialog.note.label}</Label>
                  <Textarea
                    id="capar-dialog-note"
                    value={note}
                    onChange={event => setNote(event.target.value)}
                    placeholder={activeDialog.note.placeholder}
                    maxLength={2000}
                    rows={4}
                    disabled={locked}
                    autoFocus
                  />
                </div>
              )}
              <DialogFooter className="gap-2">
                <Button variant="outline" onClick={() => setDialog(null)} disabled={locked}>Cancel</Button>
                <Button
                  onClick={confirmDialog}
                  disabled={locked || (activeDialog.note?.required && !note.trim())}
                  className={dialog.endsWith('return') ? 'bg-amber-500 text-slate-900 hover:bg-amber-400' : 'bg-[#1fd655] text-slate-900 hover:bg-[#1bd64d]'}
                >
                  {locked ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : DialogIcon && <DialogIcon className="mr-2 h-4 w-4" />}
                  {activeDialog.confirm}
                </Button>
              </DialogFooter>
            </>
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}
