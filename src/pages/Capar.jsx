import React from 'react';
import { useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { base44 } from '@/api/base44Client';
import { useAuth } from '@/lib/AuthContext';
import { Button } from '@/components/ui/button';
import { FeedbackBanner, SectionLoadingSkeleton } from '@/components/PageState';
import CaparList from '@/components/capar/CaparList';
import CaparForm from '@/components/capar/CaparForm';
import { caparQueueRole, isCaparUnavailable } from '@/lib/capar';

const PAGE_TEXT = {
  store: 'Corrective and preventive actions for your failed QA audits. Answer each one, then send it to your AM/OM.',
  verifier: 'CAPARs from your stores. Check what each store did, then send it to QA.',
  qa: 'CAPARs from failed QA audits: the store answers, the AM/OM verifies, QA checks and closes.',
};

// Not worth retrying when the database doesn't have CAPAR yet.
const retryUnlessMissing = (failureCount, error) => !isCaparUnavailable(error) && failureCount < 1;

/**
 * CAPAR: the list of CAPARs someone can see, or one CAPAR (?id=) to answer,
 * verify or check. Bell notifications and the Overview card open it here.
 */
export default function Capar() {
  const { user } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const [searchParams] = useSearchParams();
  const id = searchParams.get('id');

  const listQuery = useQuery({
    queryKey: ['capars'],
    queryFn: () => base44.capar.list({ limit: 2000 }),
    enabled: !!user && !id,
    staleTime: 30_000,
    retry: retryUnlessMissing,
  });
  const caparQuery = useQuery({
    queryKey: ['capar', id],
    queryFn: () => base44.capar.get(id),
    enabled: !!user && !!id,
    retry: retryUnlessMissing,
  });

  const active = id ? caparQuery : listQuery;
  const unavailable = active.isError && isCaparUnavailable(active.error);

  // Opened from a list in the app: back goes there. Opened from a
  // notification or a link: back goes to the CAPAR list.
  const backLabel = location.state?.backLabel;
  const goBack = () => (backLabel ? navigate(-1) : navigate('/Capar'));
  const openCapar = (capar) => navigate(`/Capar?id=${encodeURIComponent(capar.id)}`, { state: { backLabel: 'All CAPARs' } });

  let body;
  if (!user || active.isLoading) {
    body = <SectionLoadingSkeleton rows={4} label="Loading CAPAR" />;
  } else if (unavailable) {
    body = (
      <FeedbackBanner type="info" title="CAPAR isn’t set up yet">
        The database update for CAPAR hasn’t been applied. Ask your administrator to run it.
      </FeedbackBanner>
    );
  } else if (active.isError) {
    body = (
      <FeedbackBanner type="error" title="Unable to load CAPAR" actionLabel="Try again" onAction={() => active.refetch()}>
        {active.error?.message || 'Please check your connection and try again.'}
      </FeedbackBanner>
    );
  } else if (id && !caparQuery.data) {
    body = (
      <div className="space-y-4">
        <FeedbackBanner type="info" title="This CAPAR isn’t available">
          It may have been removed, or it belongs to a store you can’t see.
        </FeedbackBanner>
        <Button variant="outline" onClick={() => navigate('/Capar')}>All CAPARs</Button>
      </div>
    );
  } else if (id) {
    body = <CaparForm key={id} capar={caparQuery.data} user={user} onBack={goBack} backLabel={backLabel} />;
  } else {
    body = <CaparList capars={listQuery.data || []} user={user} onOpen={openCapar} />;
  }

  return (
    <div className="app-page-shell">
      <div className="app-page app-page-narrow">
        {!id && (
          <div className="app-page-header">
            <div>
              <p className="app-page-eyebrow">Quality Assurance</p>
              <h1 className="app-page-heading">CAPAR</h1>
              <p className="app-page-description">
                {PAGE_TEXT[caparQueueRole(user)] || 'Corrective and preventive actions for failed QA audits.'}
              </p>
            </div>
          </div>
        )}
        {body}
      </div>
    </div>
  );
}
