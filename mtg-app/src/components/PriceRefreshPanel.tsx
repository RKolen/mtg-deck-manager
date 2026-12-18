/**
 * Starts a Scryfall price refresh on demand and shows its progress.
 *
 * The refresh runs in the background on the server (it downloads the bulk
 * file and rewrites every price, which takes several minutes), so the panel
 * polls the status while it runs and reloads all data once it is done.
 */
import React, { useEffect, useRef } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { fetchPriceRefreshStatus, startPriceRefresh, type PriceRefreshStatus } from '../services/drupalApi';
import { priceRefreshSummary } from '../utils/priceRefresh';

const POLL_MS = 5000;

const PriceRefreshPanel: React.FC = () => {
  const qc = useQueryClient();
  const status = useQuery({
    queryKey: ['priceRefreshStatus'],
    queryFn: fetchPriceRefreshStatus,
    refetchInterval: q => (q.state.data?.status === 'running' ? POLL_MS : false),
  });
  const start = useMutation({
    mutationFn: startPriceRefresh,
    onSuccess: data => qc.setQueryData<PriceRefreshStatus>(['priceRefreshStatus'], data),
  });

  // When a run finishes, every price shown elsewhere is stale: reload it all.
  const previous = useRef<string | undefined>(undefined);
  const current = status.data?.status;
  useEffect(() => {
    if (previous.current === 'running' && current === 'finished') {
      void qc.invalidateQueries({ predicate: q => q.queryKey[0] !== 'priceRefreshStatus' });
    }
    previous.current = current;
  }, [current, qc]);

  const running = current === 'running' || start.isPending;
  const summary = status.data != null ? priceRefreshSummary(status.data) : null;

  return (
    <section style={{ color: 'var(--ink)' }}>
      <p style={{ marginTop: 0 }}>
        Downloads the latest Scryfall bulk data and updates the price and legality of every card. It
        runs in the background and takes several minutes; you can leave this page meanwhile.
      </p>
      {status.isError && <p style={{ color: 'var(--danger, #c33)' }}>Could not read the price refresh status.</p>}
      {summary != null && (
        <>
          <p>Prices last updated: <strong>{summary.lastUpdated}</strong></p>
          {summary.run != null && (
            <p style={{ color: summary.failed ? 'var(--danger, #c33)' : undefined }}>{summary.run}</p>
          )}
        </>
      )}
      <button type="button" onClick={() => start.mutate()} disabled={running || status.isLoading}>
        {running ? 'Refreshing prices…' : 'Refresh prices from Scryfall'}
      </button>
      {start.isError && <p style={{ color: 'var(--danger, #c33)' }}>Could not start the price refresh.</p>}
    </section>
  );
};

export default PriceRefreshPanel;
