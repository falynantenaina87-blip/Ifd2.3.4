import { useCallback, useEffect, useState } from 'react';
import { TopBar, type AppTab } from './components/TopBar';
import { SupabaseModal } from './components/SupabaseModal';
import { RobotsTab } from './components/RobotsTab';
import { CatalogueTab } from './components/CatalogueTab';
import { DeploiementTab } from './components/DeploiementTab';
import type { RobotsStatusResponse, StatsSummary } from './types';

export default function App() {
  const [activeTab, setActiveTab] = useState<AppTab>('robots');
  const [supabaseModalOpen, setSupabaseModalOpen] = useState(false);

  const [statusData, setStatusData] = useState<RobotsStatusResponse | null>(null);
  const [stats, setStats] = useState<StatsSummary | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  const fetchStatus = useCallback(async () => {
    try {
      const res = await fetch('/api/robots/status');
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = (await res.json()) as RobotsStatusResponse;
      setStatusData(data);
      setLoadError(null);
      return data;
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : 'Erreur de connexion au serveur.');
      return null;
    }
  }, []);

  const fetchStats = useCallback(async () => {
    try {
      const res = await fetch('/api/stats');
      if (!res.ok) return;
      const data = (await res.json()) as StatsSummary;
      setStats(data);
    } catch {
      // Ignore transient stats error
    }
  }, []);

  const refreshAll = useCallback(async () => {
    const s = await fetchStatus();
    if (s && !s.runtime.hydrating) {
      await fetchStats();
    }
  }, [fetchStatus, fetchStats]);

  // Initial load + smart polling:
  // While hydrating === true, ONLY poll /api/robots/status (never /api/stats or /api/catalog)
  useEffect(() => {
    void refreshAll();
  }, [refreshAll]);

  useEffect(() => {
    const isHydrating = statusData?.runtime.hydrating ?? false;
    const isRunning = statusData?.runtime.running ?? false;
    const intervalMs = isHydrating ? 1500 : isRunning ? 1500 : 5000;

    const id = setInterval(() => {
      void fetchStatus().then((latest) => {
        if (latest && !latest.runtime.hydrating) {
          void fetchStats();
        }
      });
    }, intervalMs);

    return () => clearInterval(id);
  }, [statusData?.runtime.hydrating, statusData?.runtime.running, fetchStatus, fetchStats]);

  const handlePrimaryToggle = async () => {
    if (!statusData) return;
    if (statusData.runtime.running) {
      await fetch('/api/robots/stop', { method: 'POST' });
    } else {
      await fetch('/api/robots/autopilot/run', { method: 'POST' });
    }
    void refreshAll();
  };

  const handleTriggerSupabaseSync = async () => {
    const res = await fetch('/api/supabase/sync', { method: 'POST' });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(json.error || `HTTP ${res.status}`);
    }
    void refreshAll();
  };

  return (
    <div className="min-h-screen bg-[#0B0F17] text-slate-100">
      <TopBar
        activeTab={activeTab}
        onSelectTab={setActiveTab}
        supabaseConfigured={statusData?.supabaseConfigured ?? false}
        running={statusData?.runtime.running ?? false}
        hydrating={statusData?.runtime.hydrating ?? false}
        onOpenSupabaseModal={() => setSupabaseModalOpen(true)}
        onPrimaryToggle={handlePrimaryToggle}
      />

      <main className="mx-auto max-w-[1440px] px-4 py-6 sm:px-6">
        {loadError && (
          <div
            role="alert"
            className="mb-6 rounded-xl border border-red-900/60 bg-red-950/30 px-4 py-3 text-xs text-red-200"
          >
            Impossible de contacter l’API MediaIndex : {loadError}
          </div>
        )}

        {activeTab === 'robots' && (
          statusData ? (
            <RobotsTab
              statusData={statusData}
              stats={stats}
              onRefresh={() => void refreshAll()}
              onOpenSupabaseModal={() => setSupabaseModalOpen(true)}
            />
          ) : (
            <div className="space-y-4">
              <div className="h-24 animate-pulse rounded-xl bg-slate-800/40" />
              <div className="h-64 animate-pulse rounded-xl bg-slate-800/40" />
            </div>
          )
        )}

        {activeTab === 'catalogue' && (
          <CatalogueTab hydrating={statusData?.runtime.hydrating ?? false} />
        )}

        {activeTab === 'deploiement' && (
          <DeploiementTab onTriggerSync={handleTriggerSupabaseSync} />
        )}
      </main>

      <SupabaseModal
        open={supabaseModalOpen}
        onClose={() => setSupabaseModalOpen(false)}
        onTriggerSync={handleTriggerSupabaseSync}
      />
    </div>
  );
}
