import React, { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { base44 } from '@/api/base44Client';
import { Button } from '@/components/ui/button';
import { useToast } from '@/components/ui/use-toast';
import { CaparStatusBadge } from '@/components/capar/CaparList';
import { formatCaparDay, isCaparOverdue, isCaparUnavailable } from '@/lib/capar';
import { auditResult, submissionScore } from '@/lib/auditScore';
import { isWalkthrough } from '@/lib/auditTypes';
import { ClipboardCheck, Loader2, Send } from 'lucide-react';

const isQaReviewer = (user) => user?.user_type === 'admin' || String(user?.department_name || '').trim().toLowerCase() === 'quality assurance';

/**
 * On a failed, graded QA audit: where its CAPAR stands, with a link to it.
 * QA can send one for a failed audit that has none (one submitted before
 * CAPAR existed). Shows nothing for other audits, or before the database
 * has CAPAR.
 */
export default function SubmissionCaparPanel({ submission, template, user }) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const [sending, setSending] = useState(false);

  const failedQaAudit = !!template?.requires_audit_type
    && !submission?.is_draft
    && !isWalkthrough(submission)
    && auditResult(submissionScore(submission), template) === 'FAIL';

  const caparQuery = useQuery({
    queryKey: ['capar-for-submission', submission?.id],
    queryFn: () => base44.capar.forSubmission(submission.id),
    enabled: failedQaAudit && !!user,
    retry: (failureCount, error) => !isCaparUnavailable(error) && failureCount < 1,
  });

  if (!failedQaAudit || !user || caparQuery.isLoading || caparQuery.isError) return null;
  const capar = caparQuery.data;
  if (!capar && !isQaReviewer(user)) return null;

  const send = async () => {
    setSending(true);
    try {
      await base44.capar.sendForSubmission(submission.id);
      await caparQuery.refetch();
      queryClient.invalidateQueries({ queryKey: ['capars'] });
      queryClient.invalidateQueries({ queryKey: ['capar-queue'] });
      toast({ title: 'CAPAR sent to the store', description: 'The store has been notified.' });
    } catch (error) {
      toast({ title: 'Couldn’t send the CAPAR', description: error?.message || 'Please try again.', variant: 'destructive' });
    } finally {
      setSending(false);
    }
  };

  const overdue = isCaparOverdue(capar);

  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-xl border-2 border-slate-200 bg-white px-5 py-3">
      <ClipboardCheck className="h-5 w-5 shrink-0 text-slate-500" />
      <span className="text-sm font-semibold text-slate-900">CAPAR</span>
      {capar ? (
        <>
          <CaparStatusBadge status={capar.status} />
          <span className="text-xs text-slate-500">
            {capar.ncf_count} NCF{capar.ncf_count === 1 ? '' : 's'}
            {capar.due_date && capar.status !== 'closed' && (
              <span className={overdue ? 'font-semibold text-red-600' : ''}>
                {' · '}{overdue ? 'Overdue since' : 'Due'} {formatCaparDay(capar.due_date)}
              </span>
            )}
          </span>
          <Button
            variant="outline"
            size="sm"
            className="ml-auto"
            onClick={() => navigate(`/Capar?id=${encodeURIComponent(capar.id)}`, { state: { backLabel: 'Back' } })}
          >
            Open CAPAR
          </Button>
        </>
      ) : (
        <>
          <span className="text-xs text-slate-500">This audit failed but has no CAPAR yet.</span>
          <Button size="sm" className="ml-auto bg-[#1fd655] text-slate-900 hover:bg-[#1bd64d]" onClick={send} disabled={sending}>
            {sending ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Send className="mr-2 h-4 w-4" />}
            Send CAPAR to the store
          </Button>
        </>
      )}
    </div>
  );
}
