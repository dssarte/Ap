import React from 'react';
import { useNavigate } from 'react-router-dom';
import { Button } from '@/components/ui/button';
import { ClipboardCheck } from 'lucide-react';
import { useCaparQueue } from '@/components/capar/useCaparQueue';
import { QUEUE_WORDING, formatCaparDay, isCaparOverdue } from '@/lib/capar';
import { formatScore } from '@/lib/auditScore';

const INTRO = {
  store: 'QA found non-conformances in an audit of your store. Fill in the corrective and preventive actions, then send them to your AM/OM.',
  verifier: 'Your stores have answered their CAPARs. Check what they did, then send them to QA.',
  qa: 'The AM/OM has verified these. Check them, then close them or return them to the store.',
};

const SHOWN = 3;

/**
 * Overview card: the CAPARs waiting for the signed-in user, oldest first.
 * Shows nothing when none are waiting (or CAPAR isn't set up yet).
 */
export default function CaparActionCard({ user }) {
  const navigate = useNavigate();
  const { role, waiting, available } = useCaparQueue(user);
  if (!available || !waiting.length) return null;

  const wording = QUEUE_WORDING[role];
  const oldestFirst = [...waiting].sort((a, b) => String(a.updated_date).localeCompare(String(b.updated_date)));
  const open = (capar) => navigate(`/Capar?id=${encodeURIComponent(capar.id)}`, { state: { backLabel: 'Overview' } });
  const title = `${waiting.length} ${waiting.length === 1 ? wording.one : wording.many}`;

  return (
    <section className="mb-5 rounded-2xl border border-amber-200 bg-amber-50 p-4 sm:p-5" aria-label={title}>
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="flex min-w-0 gap-3">
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-amber-500 text-white">
            <ClipboardCheck className="h-5 w-5" />
          </div>
          <div className="min-w-0">
            <p className="text-base font-semibold text-slate-900">{title}</p>
            <p className="mt-0.5 text-sm text-slate-600">{INTRO[role]}</p>
          </div>
        </div>
        {waiting.length > 1 && (
          <Button variant="outline" onClick={() => navigate('/Capar')} className="shrink-0 bg-white">See all</Button>
        )}
      </div>
      <ul className="mt-3 space-y-2">
        {oldestFirst.slice(0, SHOWN).map(capar => {
          const overdue = isCaparOverdue(capar);
          return (
            <li key={capar.id}>
              <button
                type="button"
                onClick={() => open(capar)}
                className="flex w-full items-center gap-3 rounded-xl border border-amber-200 bg-white px-4 py-3 text-left transition-colors hover:border-amber-300 hover:bg-amber-50/40"
              >
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm font-semibold text-slate-900">
                    {role === 'store' ? capar.template_title : capar.store_name}
                  </span>
                  <span className="mt-0.5 flex flex-wrap gap-x-2 text-xs text-slate-500">
                    {role !== 'store' && <span className="truncate">{capar.template_title}</span>}
                    <span className="font-semibold text-red-600">{formatScore(capar.score)}</span>
                    <span>{capar.ncf_count} NCF{capar.ncf_count === 1 ? '' : 's'}</span>
                    {capar.last_return && role === 'store' && (
                      <span className="font-semibold text-amber-700">Returned by {capar.last_return.by_role === 'qa' ? 'QA' : 'the AM/OM'}</span>
                    )}
                    {capar.due_date && (
                      <span className={overdue ? 'font-semibold text-red-600' : ''}>
                        {overdue ? 'Overdue since' : 'Due'} {formatCaparDay(capar.due_date)}
                      </span>
                    )}
                  </span>
                </span>
                <span className="shrink-0 rounded-lg bg-[#1fd655] px-3 py-1.5 text-xs font-bold text-slate-900">{wording.action}</span>
              </button>
            </li>
          );
        })}
      </ul>
      {waiting.length > SHOWN && (
        <p className="mt-2 text-xs text-slate-500">and {waiting.length - SHOWN} more</p>
      )}
    </section>
  );
}
