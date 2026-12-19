import { Database, Play, Square } from 'lucide-react';

export type AppTab = 'robots' | 'catalogue' | 'deploiement';

interface TopBarProps {
  activeTab: AppTab;
  onSelectTab: (tab: AppTab) => void;
  supabaseConfigured: boolean;
  running: boolean;
  hydrating: boolean;
  onOpenSupabaseModal: () => void;
  onPrimaryToggle: () => void;
}

export function TopBar({
  activeTab,
  onSelectTab,
  supabaseConfigured,
  running,
  hydrating,
  onOpenSupabaseModal,
  onPrimaryToggle,
}: TopBarProps) {
  const tabs: Array<{ id: AppTab; label: string }> = [
    { id: 'robots', label: 'Robots' },
    { id: 'catalogue', label: 'Catalogue' },
    { id: 'deploiement', label: 'Déploiement' },
  ];

  return (
    <header className="sticky top-0 z-40 h-14 border-b border-slate-800/90 bg-[#0B0F17]/95 backdrop-blur-sm">
      <div className="mx-auto flex h-full max-w-[1440px] items-center justify-between gap-2 px-3 sm:gap-6 sm:px-6">
        {/* Zone 1: Single-line Brand Wordmark */}
        <button
          type="button"
          onClick={() => onSelectTab('robots')}
          className="font-display text-base font-bold tracking-tight text-slate-50 whitespace-nowrap shrink-0 sm:text-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 rounded"
        >
          MediaIndex
        </button>

        {/* Zone 2: Clean single-line navigation links */}
        <nav aria-label="Navigation principale" className="flex items-center gap-3 sm:gap-6">
          {tabs.map((tab) => {
            const isActive = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => onSelectTab(tab.id)}
                aria-current={isActive ? 'page' : undefined}
                className={`relative py-4 text-xs sm:text-sm font-medium transition-colors whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 ${
                  isActive ? 'text-slate-50' : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                {tab.label}
                {isActive && (
                  <span className="absolute inset-x-0 bottom-0 h-0.5 bg-blue-500" aria-hidden="true" />
                )}
              </button>
            );
          })}
        </nav>

        {/* Zone 3: Supabase status trigger + Primary Start/Stop CTA */}
        <div className="flex items-center gap-2 sm:gap-3 shrink-0">
          <button
            type="button"
            onClick={onOpenSupabaseModal}
            aria-label={`Supabase : ${supabaseConfigured ? 'Configuré' : 'Local'}`}
            className="flex items-center gap-1.5 rounded-lg border border-slate-800 bg-[#111827] px-2 py-1.5 text-xs font-medium text-slate-300 transition-colors hover:border-slate-700 hover:text-slate-100 whitespace-nowrap shrink-0 sm:px-3 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500"
          >
            <Database className="h-3.5 w-3.5 text-slate-400" aria-hidden="true" />
            <span className="hidden md:inline">Supabase :</span>
            <span className={`hidden sm:inline ${supabaseConfigured ? 'text-emerald-400' : 'text-amber-400'}`}>
              {supabaseConfigured ? 'Configuré' : 'Local'}
            </span>
          </button>

          <button
            type="button"
            disabled={hydrating}
            onClick={onPrimaryToggle}
            aria-label={running ? 'Arrêter le robot' : 'Démarrer le cycle'}
            className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-semibold transition-colors whitespace-nowrap shrink-0 sm:px-4 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 disabled:opacity-50 ${
              running
                ? 'bg-red-600 text-white hover:bg-red-500'
                : 'bg-blue-600 text-white hover:bg-blue-500'
            }`}
          >
            {running ? (
              <>
                <Square className="h-3.5 w-3.5 fill-current" aria-hidden="true" />
                <span className="hidden sm:inline">Arrêter</span>
              </>
            ) : (
              <>
                <Play className="h-3.5 w-3.5 fill-current" aria-hidden="true" />
                <span className="hidden sm:inline">Démarrer</span>
              </>
            )}
          </button>
        </div>
      </div>
    </header>
  );
}
