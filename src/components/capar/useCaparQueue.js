import { useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { base44 } from '@/api/base44Client';
import { STEP_FOR_ROLE, caparActionFor, caparQueueRole, isCaparUnavailable } from '@/lib/capar';

// The CAPARs waiting for the signed-in user (a store's to answer, a Store
// Manager's to verify, QA's to check), for the Overview card and the menu
// badge. `available` stays false until the database has the CAPAR update,
// so nothing CAPAR shows before then.
export function useCaparQueue(user) {
  const role = caparQueueRole(user);
  const query = useQuery({
    queryKey: ['capar-queue', user?.email, role],
    queryFn: () => base44.capar.list({ statuses: [STEP_FOR_ROLE[role]], limit: 500 }),
    enabled: !!role,
    staleTime: 60_000,
    retry: (failureCount, error) => !isCaparUnavailable(error) && failureCount < 2,
  });
  const waiting = useMemo(
    () => (query.data || []).filter(capar => caparActionFor(user, capar)),
    [query.data, user],
  );
  return {
    role,
    waiting,
    available: !!role && !(query.isError && isCaparUnavailable(query.error)),
    isLoading: query.isLoading,
  };
}
