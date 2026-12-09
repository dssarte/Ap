import React, { useMemo, useState } from 'react';
import { Badge } from '@/components/ui/badge';
import { Input } from '@/components/ui/input';
import { Card, CardContent } from '@/components/ui/card';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import TablePagination from '@/components/TablePagination';
import { usePagination } from '@/hooks/usePagination';
import { ChevronRight, ClipboardCheck, Search } from 'lucide-react';
import { CAPAR_STATUSES, caparActionFor, caparQueueRole, formatCaparDay, isCaparOverdue } from '@/lib/capar';
import { formatPHDate } from '@/lib/dateUtils';
import { formatScore } from '@/lib/auditScore';

export function CaparStatusBadge({ status, className = '' }) {
  const meta = CAPAR_STATUSES[status];
  return (
    <Badge className={`${meta?.badge || 'bg-slate-100 text-slate-700'} border-0 font-semibold shadow-none hover:opacity-90 ${className}`}>
      {meta?.label || status}
    </Badge>
  );
}

const TURN_TAB_LABEL = { store: 'To answer', verifier: 'To verify', qa: 'To check' };

const OWNERSHIP_OPTIONS = [
  { value: 'all', label: 'All stores' },
  { value: 'corporate', label: 'Corporate' },
  { value: 'franchise', label: 'Franchise' },
];

const tabClass = 'rounded-lg px-4 h-9 text-slate-600 transition-all hover:text-slate-900 data-[state=active]:bg-[#1fd655] data-[state=active]:text-slate-900 data-[state=active]:font-bold data-[state=active]:shadow-sm';

/**
 * The CAPARs someone can see, with tabs: theirs to act on (store, AM/OM or
 * QA), still open, closed, and all. Used by the CAPAR page and the QA
 * Dashboard's CAPAR view. `capars` comes newest change first.
 */
export default function CaparList({ capars, user, onOpen, showOwnership = false }) {
  const queueRole = caparQueueRole(user);
  const [tab, setTab] = useState(queueRole ? 'turn' : 'open');
  const [ownership, setOwnership] = useState('all');
  const [search, setSearch] = useState('');

  const counted = useMemo(() => {
    const inOwnership = ownership === 'all' ? capars : capars.filter(c => (c.ownership || 'corporate') === ownership);
    return {
      // Oldest first: the one waiting longest comes up first.
      turn: inOwnership.filter(c => caparActionFor(user, c)).sort((a, b) => String(a.updated_date).localeCompare(String(b.updated_date))),
      open: inOwnership.filter(c => c.status !== 'closed'),
      closed: inOwnership.filter(c => c.status === 'closed'),
      all: inOwnership,
    };
  }, [capars, ownership, user]);

  const shown = useMemo(() => {
    const term = search.trim().toLowerCase();
    const list = counted[tab] || [];
    if (!term) return list;
    return list.filter(c => [c.store_name, c.store_label, c.template_title, c.auditor_name]
      .some(value => String(value || '').toLowerCase().includes(term)));
  }, [counted, tab, search]);

  const pages = usePagination(shown, 20);

  const tabs = [
    ...(queueRole ? [{ value: 'turn', label: TURN_TAB_LABEL[queueRole] }] : []),
    { value: 'open', label: 'In progress' },
    { value: 'closed', label: 'Closed' },
    { value: 'all', label: 'All' },
  ];

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-3">
        <Tabs value={tab} onValueChange={setTab} className="max-w-full">
          <div className="overflow-x-auto">
            <TabsList aria-label="Which CAPARs" className="flex h-auto w-max gap-1 rounded-xl border border-slate-200 bg-white p-1 shadow-sm">
              {tabs.map(option => (
                <TabsTrigger key={option.value} value={option.value} className={tabClass}>
                  {option.label}
                  <span className="ml-1.5 text-xs font-normal opacity-70">{counted[option.value].length}</span>
                </TabsTrigger>
              ))}
            </TabsList>
          </div>
        </Tabs>
        {showOwnership && (
          <Tabs value={ownership} onValueChange={setOwnership} className="max-w-full">
            <div className="overflow-x-auto">
              <TabsList aria-label="Store ownership" className="flex h-auto w-max gap-1 rounded-xl border border-slate-200 bg-white p-1 shadow-sm">
                {OWNERSHIP_OPTIONS.map(option => (
                  <TabsTrigger key={option.value} value={option.value} className={tabClass}>{option.label}</TabsTrigger>
                ))}
              </TabsList>
            </div>
          </Tabs>
        )}
        <div className="relative w-full sm:ml-auto sm:w-64">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
          <Input
            value={search}
            onChange={e => setSearch(e.target.value)}
            placeholder="Search store or checklist"
            aria-label="Search CAPARs"
            className="h-9 pl-9"
          />
        </div>
      </div>

      {shown.length === 0 ? (
        <Card className="border-2 border-dashed border-slate-200">
          <CardContent className="py-14 text-center">
            <ClipboardCheck className="mx-auto mb-3 h-11 w-11 text-slate-300" />
            <p className="text-slate-400">
              {search.trim()
                ? 'No CAPARs match your search.'
                : tab === 'turn' ? 'Nothing waiting for you.' : 'No CAPARs here yet.'}
            </p>
          </CardContent>
        </Card>
      ) : (
        <Card className="border-2 border-slate-200">
          <CardContent className="p-0">
            <ul className="divide-y divide-slate-100">
              {pages.pageItems.map(capar => {
                const yourTurn = !!caparActionFor(user, capar);
                const overdue = isCaparOverdue(capar);
                return (
                  <li key={capar.id}>
                    <button
                      type="button"
                      onClick={() => onOpen(capar)}
                      className="flex w-full items-center gap-3 px-4 py-3 text-left transition-colors hover:bg-slate-50 sm:px-5"
                    >
                      <span className="min-w-0 flex-1">
                        <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
                          <span className="truncate text-sm font-semibold text-slate-900">{capar.store_name}</span>
                          <CaparStatusBadge status={capar.status} />
                          {yourTurn && tab !== 'turn' && (
                            <Badge className="border-0 bg-[#1fd655] text-slate-900 shadow-none hover:bg-[#1fd655]">Your turn</Badge>
                          )}
                        </span>
                        <span className="mt-0.5 block truncate text-xs text-slate-500">{capar.template_title}</span>
                        <span className="mt-1 flex flex-wrap gap-x-3 gap-y-0.5 text-xs text-slate-500">
                          <span>Audit {formatPHDate(capar.audit_date || capar.created_date)}</span>
                          <span className="font-semibold text-red-600">{formatScore(capar.score)}</span>
                          <span>{capar.ncf_count} NCF{capar.ncf_count === 1 ? '' : 's'}</span>
                          {capar.due_date && capar.status !== 'closed' && (
                            <span className={overdue ? 'font-semibold text-red-600' : ''}>
                              {overdue ? 'Overdue since' : 'Due'} {formatCaparDay(capar.due_date)}
                            </span>
                          )}
                        </span>
                      </span>
                      <ChevronRight className="h-4 w-4 shrink-0 text-slate-300" />
                    </button>
                  </li>
                );
              })}
            </ul>
            <TablePagination
              page={pages.page}
              totalPages={pages.totalPages}
              onPageChange={pages.setPage}
              className="border-t border-slate-100 px-5 py-3"
            />
          </CardContent>
        </Card>
      )}
    </div>
  );
}
