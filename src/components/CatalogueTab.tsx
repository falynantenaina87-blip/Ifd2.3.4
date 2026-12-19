import { useCallback, useEffect, useState } from 'react';
import {
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Download,
  ExternalLink,
  Search,
} from 'lucide-react';
import type { FilmWithLecteurs, FlatLecteurRow } from '../types';

interface CatalogueTabProps {
  hydrating: boolean;
}

export function CatalogueTab({ hydrating }: CatalogueTabProps) {
  const [mode, setMode] = useState<'fiches' | 'liens'>('fiches');
  const [search, setSearch] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [mediaType, setMediaType] = useState('all');
  const [langue, setLangue] = useState('all');
  const [lecteursFilter, setLecteursFilter] = useState<'all' | 'zero' | 'with_lecteurs'>('all');
  const [page, setPage] = useState(1);

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [items, setItems] = useState<Array<FilmWithLecteurs | FlatLecteurRow>>([]);
  const [total, setTotal] = useState(0);
  const [totalPages, setTotalPages] = useState(1);
  const [expandedIds, setExpandedIds] = useState<Record<number, boolean>>({});

  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedSearch(search);
      setPage(1);
    }, 250);
    return () => clearTimeout(timer);
  }, [search]);

  const fetchCatalogue = useCallback(async () => {
    if (hydrating) return;
    setLoading(true);
    setError(null);
    try {
      const params = new URLSearchParams({
        mode,
        page: String(page),
        pageSize: '100',
      });
      if (debouncedSearch) params.set('search', debouncedSearch);
      if (mediaType !== 'all') params.set('mediaType', mediaType);
      if (langue !== 'all') params.set('langue', langue);
      if (mode === 'fiches' && lecteursFilter !== 'all') params.set('lecteursFilter', lecteursFilter);

      const res = await fetch(`/api/catalog?${params.toString()}`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      setItems(data.items || []);
      setTotal(Number(data.total || 0));
      setTotalPages(Number(data.totalPages || 1));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Erreur chargement catalogue.');
    } finally {
      setLoading(false);
    }
  }, [hydrating, mode, page, debouncedSearch, mediaType, langue, lecteursFilter]);

  useEffect(() => {
    void fetchCatalogue();
  }, [fetchCatalogue]);

  const toggleExpand = (id: number) => {
    setExpandedIds((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  return (
    <div className="space-y-5">
      {/* Toolbar: Mode Switch + Search + Filters + Streaming Exports */}
      <div className="flex flex-col gap-4 rounded-xl border border-slate-800 bg-[#111827] p-4 lg:flex-row lg:items-center lg:justify-between">
        <div className="flex flex-wrap items-center gap-3">
          {/* Segmented Mode Control */}
          <div className="flex items-center rounded-lg bg-[#0B0F17] p-1">
            <button
              type="button"
              onClick={() => {
                setMode('fiches');
                setPage(1);
              }}
              className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                mode === 'fiches'
                  ? 'bg-blue-600 text-white'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              Fiches
            </button>
            <button
              type="button"
              onClick={() => {
                setMode('liens');
                setPage(1);
              }}
              className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                mode === 'liens'
                  ? 'bg-blue-600 text-white'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              Liens
            </button>
          </div>

          {/* Search */}
          <div className="relative min-w-[220px] flex-1 sm:flex-initial">
            <Search
              className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-500"
              aria-hidden="true"
            />
            <label htmlFor="catalog-search" className="sr-only">
              Rechercher dans le catalogue
            </label>
            <input
              id="catalog-search"
              type="search"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Titre, fournisseur, épisode…"
              className="w-full rounded-lg border border-slate-700 bg-[#0B0F17] py-1.5 pl-8 pr-3 text-xs text-slate-100 placeholder:text-slate-500 focus:border-blue-500 focus:outline-none"
            />
          </div>

          {/* Filters */}
          <div>
            <label htmlFor="filter-type" className="sr-only">
              Filtrer par type
            </label>
            <select
              id="filter-type"
              value={mediaType}
              onChange={(e) => {
                setMediaType(e.target.value);
                setPage(1);
              }}
              className="rounded-lg border border-slate-700 bg-[#0B0F17] px-2.5 py-1.5 text-xs text-slate-200 focus:border-blue-500 focus:outline-none"
            >
              <option value="all">Tous types</option>
              <option value="film">Films</option>
              <option value="serie">Séries</option>
              <option value="anime">Animés</option>
            </select>
          </div>

          <div>
            <label htmlFor="filter-lang" className="sr-only">
              Filtrer par langue
            </label>
            <select
              id="filter-lang"
              value={langue}
              onChange={(e) => {
                setLangue(e.target.value);
                setPage(1);
              }}
              className="rounded-lg border border-slate-700 bg-[#0B0F17] px-2.5 py-1.5 text-xs text-slate-200 focus:border-blue-500 focus:outline-none"
            >
              <option value="all">Toutes langues</option>
              <option value="VF">VF</option>
              <option value="VOSTFR">VOSTFR</option>
              <option value="MULTI">MULTI</option>
              <option value="VO">VO</option>
              <option value="Inconnue">Inconnue</option>
            </select>
          </div>

          <div>
            <label htmlFor="filter-lecteurs" className="sr-only">
              Filtrer par lecteurs
            </label>
            <select
              id="filter-lecteurs"
              value={lecteursFilter}
              onChange={(e) => {
                const next = e.target.value as 'all' | 'zero' | 'with_lecteurs';
                setLecteursFilter(next);
                if (next === 'zero' && mode === 'liens') {
                  setMode('fiches');
                }
                setPage(1);
              }}
              className="rounded-lg border border-slate-700 bg-[#0B0F17] px-2.5 py-1.5 text-xs text-slate-200 focus:border-blue-500 focus:outline-none"
            >
              <option value="all">Tous lecteurs</option>
              <option value="zero">0 lecteur uniquement</option>
              <option value="with_lecteurs">Avec lecteurs</option>
            </select>
          </div>
        </div>

        {/* Streaming Exports */}
        <div className="flex items-center gap-2 shrink-0">
          <a
            href="/api/catalog/export?format=csv"
            download="mediaindex-catalogue.csv"
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-[#0B0F17] px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-800 whitespace-nowrap"
          >
            <Download className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Export CSV</span>
          </a>
          <a
            href="/api/catalog/export?format=json"
            download="mediaindex-catalogue.json"
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-[#0B0F17] px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-800 whitespace-nowrap"
          >
            <Download className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Export JSON</span>
          </a>
        </div>
      </div>

      {/* Table / List Content */}
      {hydrating ? (
        <div className="rounded-xl border border-slate-800 bg-[#111827] p-8 text-center text-sm text-slate-400">
          Restauration initiale en cours… Le catalogue sera consultable dès la fin de l’hydratation.
        </div>
      ) : error ? (
        <div className="rounded-xl border border-red-900/50 bg-red-950/30 p-6 text-center text-sm text-red-300">
          {error}
        </div>
      ) : loading ? (
        <div className="space-y-2 rounded-xl border border-slate-800 bg-[#111827] p-4">
          {Array.from({ length: 5 }).map((_, i) => (
            <div key={i} className="h-10 animate-pulse rounded-lg bg-slate-800/50" />
          ))}
        </div>
      ) : items.length === 0 ? (
        <div className="rounded-xl border border-slate-800 bg-[#111827] p-10 text-center">
          <p className="text-sm font-medium text-slate-200">Aucun résultat correspondant</p>
          <p className="mt-1 text-xs text-slate-400">
            Ajustez vos filtres ou lancez l’extracteur depuis l’onglet Robots.
          </p>
        </div>
      ) : mode === 'fiches' ? (
        <div className="overflow-hidden rounded-xl border border-slate-800 bg-[#111827]">
          <div className="divide-y divide-slate-800/80">
            {(items as FilmWithLecteurs[]).map((film) => {
              const isOpen = Boolean(expandedIds[film.id]);
              return (
                <div key={film.id} className="transition-colors hover:bg-slate-900/40">
                  <button
                    type="button"
                    onClick={() => toggleExpand(film.id)}
                    aria-expanded={isOpen}
                    className="flex w-full items-center justify-between gap-4 px-5 py-3.5 text-left"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-medium text-sm text-slate-100 truncate">
                          {film.titre}
                        </span>
                        {film.code_episode && (
                          <span className="font-mono text-xs text-blue-400">
                            {film.code_episode}
                          </span>
                        )}
                      </div>
                      <div className="mt-0.5 flex flex-wrap items-center gap-2 text-xs text-slate-400">
                        <span className="capitalize">{film.media_type}</span>
                        {film.annee && (
                          <>
                            <span aria-hidden="true">·</span>
                            <span className="tabular-nums">{film.annee}</span>
                          </>
                        )}
                        <span aria-hidden="true">·</span>
                        <span className="font-mono truncate max-w-md text-slate-500">
                          {film.url_source}
                        </span>
                      </div>
                    </div>

                    <div className="flex items-center gap-4 shrink-0 text-xs tabular-nums">
                      <span className="text-slate-300">
                        <span
                          className={`font-mono ${
                            film.lecteurs.length === 0 ? 'text-amber-400' : 'text-emerald-400'
                          }`}
                        >
                          {film.lecteurs.length}
                        </span>{' '}
                        lecteur{film.lecteurs.length > 1 ? 's' : ''}
                      </span>
                      <ChevronDown
                        className={`h-4 w-4 text-slate-400 transition-transform ${
                          isOpen ? 'rotate-180' : ''
                        }`}
                        aria-hidden="true"
                      />
                    </div>
                  </button>

                  {isOpen && (
                    <div className="border-t border-slate-800/70 bg-[#0B0F17] px-5 py-3">
                      {film.lecteurs.length === 0 ? (
                        <p className="text-xs text-slate-500">Aucun lecteur attaché à cette fiche.</p>
                      ) : (
                        <div className="overflow-x-auto">
                          <table className="w-full text-left text-xs">
                            <thead className="text-slate-400 border-b border-slate-800">
                              <tr>
                                <th className="py-2 pr-3 font-medium">Serveur</th>
                                <th className="py-2 pr-3 font-medium">Fournisseur</th>
                                <th className="py-2 pr-3 font-medium">Langue</th>
                                <th className="py-2 pr-3 font-medium">Qualité</th>
                                <th className="py-2 font-medium">URL Iframe</th>
                              </tr>
                            </thead>
                            <tbody className="divide-y divide-slate-800/50 text-slate-200">
                              {film.lecteurs.map((l) => (
                                <tr key={l.id} className="h-9">
                                  <td className="py-1.5 pr-3 whitespace-nowrap">{l.nom_serveur}</td>
                                  <td className="py-1.5 pr-3 whitespace-nowrap">{l.fournisseur}</td>
                                  <td className="py-1.5 pr-3 whitespace-nowrap">{l.langue}</td>
                                  <td className="py-1.5 pr-3 font-mono whitespace-nowrap">
                                    {l.qualite}
                                  </td>
                                  <td className="py-1.5 font-mono text-slate-400 max-w-sm truncate">
                                    <a
                                      href={l.url_iframe}
                                      target="_blank"
                                      rel="noreferrer"
                                      className="inline-flex items-center gap-1 hover:text-blue-400"
                                    >
                                      <span className="truncate max-w-xs">{l.url_iframe}</span>
                                      <ExternalLink className="h-3 w-3 shrink-0" aria-hidden="true" />
                                    </a>
                                  </td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      ) : (
        /* Flat Links Mode */
        <div className="overflow-x-auto rounded-xl border border-slate-800 bg-[#111827]">
          <table className="w-full text-left text-xs">
            <thead className="border-b border-slate-800 bg-[#0B0F17] text-slate-400">
              <tr>
                <th className="px-4 py-3 font-medium">Média</th>
                <th className="px-4 py-3 font-medium">Type</th>
                <th className="px-4 py-3 font-medium">Fournisseur</th>
                <th className="px-4 py-3 font-medium">Langue</th>
                <th className="px-4 py-3 font-medium">Qualité</th>
                <th className="px-4 py-3 font-medium">Iframe</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/70 text-slate-200">
              {(items as FlatLecteurRow[]).map((row) => (
                <tr key={row.id} className="h-10 hover:bg-slate-900/40">
                  <td className="px-4 py-2 font-medium text-slate-100 max-w-xs truncate">
                    {row.film_titre}
                    {row.code_episode ? ` · ${row.code_episode}` : ''}
                  </td>
                  <td className="px-4 py-2 capitalize text-slate-400 whitespace-nowrap">
                    {row.media_type}
                  </td>
                  <td className="px-4 py-2 whitespace-nowrap">{row.fournisseur}</td>
                  <td className="px-4 py-2 whitespace-nowrap">{row.langue}</td>
                  <td className="px-4 py-2 font-mono whitespace-nowrap">{row.qualite}</td>
                  <td className="px-4 py-2 font-mono text-slate-400 max-w-xs truncate">
                    {row.url_iframe}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {/* Server-Side Pagination (100/page) */}
      <div className="flex flex-wrap items-center justify-between gap-4 rounded-xl border border-slate-800 bg-[#111827] px-4 py-3 text-xs text-slate-400">
        <span className="tabular-nums">
          Total : <strong className="text-slate-200">{total}</strong>{' '}
          {mode === 'fiches' ? 'fiche(s)' : 'lien(s)'} (100 max / page)
        </span>
        <div className="flex items-center gap-2 tabular-nums">
          <button
            type="button"
            disabled={page <= 1}
            onClick={() => setPage((p) => Math.max(1, p - 1))}
            className="inline-flex items-center gap-1 rounded-lg border border-slate-700 px-2.5 py-1.5 text-slate-200 hover:bg-slate-800 disabled:opacity-40"
          >
            <ChevronLeft className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Précédent</span>
          </button>
          <span className="px-2 font-mono text-slate-300">
            Page {page} / {totalPages}
          </span>
          <button
            type="button"
            disabled={page >= totalPages}
            onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
            className="inline-flex items-center gap-1 rounded-lg border border-slate-700 px-2.5 py-1.5 text-slate-200 hover:bg-slate-800 disabled:opacity-40"
          >
            <span>Suivant</span>
            <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        </div>
      </div>
    </div>
  );
}
