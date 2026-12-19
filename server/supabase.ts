import type { FilmRecord, LecteurRecord, MediaType, SitemapEntry, SupabaseStatusSummary, ZeroLecteursSampleItem } from './types.ts';
import {
  db,
  getLocalCounts,
  insertHydratedFilmsBatch,
  insertHydratedLecteursBatch,
  insertSitemapEntriesBatch,
  invalidateStatsCache,
  markExistingFilmsAsScanned,
  walCheckpointTruncate,
} from './db.ts';
import { shouldSkipHydrationByCounts } from './autopilotLogic.ts';

const PAGE_SIZE = 500;
const MEMORY_GC_THRESHOLD_MB = 200;
const MEMORY_CIRCUIT_BREAKER_MB = 380;

export function getSupabaseConfig(): {
  configured: boolean;
  url: string;
  key: string;
  urlHost: string | null;
} {
  const url = (process.env.SUPABASE_URL || '').trim().replace(/\/+$/, '');
  const key = (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  let urlHost: string | null = null;
  if (url) {
    try {
      urlHost = new URL(url).hostname;
    } catch {
      urlHost = url;
    }
  }
  return {
    configured: Boolean(url && key),
    url,
    key,
    urlHost,
  };
}

function getHeaders(key: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    apikey: key,
    Authorization: `Bearer ${key}`,
    'Content-Type': 'application/json',
    ...extra,
  };
}

export function getRssMb(): number {
  return Math.round(process.memoryUsage().rss / (1024 * 1024));
}

function maybeRunGcAndCheckCircuitBreaker(
  onLog?: (level: 'warn' | 'info', msg: string) => void,
  gcThresholdMb = MEMORY_GC_THRESHOLD_MB,
  circuitBreakerMb = MEMORY_CIRCUIT_BREAKER_MB
): boolean {
  const rssMb = getRssMb();
  if (rssMb > gcThresholdMb && typeof (globalThis as { gc?: () => void }).gc === 'function') {
    (globalThis as { gc: () => void }).gc();
  }
  const afterGcMb = getRssMb();
  if (afterGcMb > circuitBreakerMb) {
    onLog?.(
      'warn',
      `Coupe-circuit mémoire déclenché (${afterGcMb} Mo RSS > ${circuitBreakerMb} Mo) pour éviter un OOM 502.`
    );
    return true; // abort
  }
  return false;
}

function yieldEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

async function fetchRemoteCount(url: string, key: string, table: string): Promise<number | null> {
  try {
    const res = await fetch(`${url}/rest/v1/${table}?select=id&limit=1`, {
      method: 'HEAD',
      headers: getHeaders(key, { Prefer: 'count=exact' }),
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return null;
    const range = res.headers.get('content-range');
    if (!range) return null;
    const total = range.split('/')[1];
    const parsed = parseInt(total || '', 10);
    return Number.isFinite(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export async function testSupabaseConnection(
  hydrating = false,
  hydrationMessage: string | null = null
): Promise<SupabaseStatusSummary> {
  const cfg = getSupabaseConfig();
  const localCounts = getLocalCounts();
  if (!cfg.configured) {
    return {
      configured: false,
      urlHost: null,
      connected: false,
      lastCheckedAt: new Date().toISOString(),
      error: 'Variables SUPABASE_URL ou SUPABASE_SERVICE_ROLE_KEY non configurées.',
      remoteCounts: { films: null, lecteurs: null, sitemap_entries: null },
      localCounts,
      hydrating,
      hydrationMessage,
    };
  }

  try {
    const res = await fetch(`${cfg.url}/rest/v1/films?select=id&limit=1`, {
      method: 'GET',
      headers: getHeaders(cfg.key),
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) {
      const txt = await res.text();
      return {
        configured: true,
        urlHost: cfg.urlHost,
        connected: false,
        lastCheckedAt: new Date().toISOString(),
        error: `HTTP ${res.status}: ${txt.slice(0, 140)}`,
        remoteCounts: { films: null, lecteurs: null, sitemap_entries: null },
        localCounts,
        hydrating,
        hydrationMessage,
      };
    }

    const [filmsCount, lecteursCount, sitemapCount] = await Promise.all([
      fetchRemoteCount(cfg.url, cfg.key, 'films'),
      fetchRemoteCount(cfg.url, cfg.key, 'lecteurs'),
      (async () => {
        try {
          const r = await fetch(`${cfg.url}/rest/v1/sitemap_entries?select=url&limit=1`, {
            method: 'HEAD',
            headers: getHeaders(cfg.key, { Prefer: 'count=exact' }),
            signal: AbortSignal.timeout(8000),
          });
          const range = r.headers.get('content-range');
          const n = parseInt(range?.split('/')[1] || '', 10);
          return Number.isFinite(n) ? n : null;
        } catch {
          return null;
        }
      })(),
    ]);

    return {
      configured: true,
      urlHost: cfg.urlHost,
      connected: true,
      lastCheckedAt: new Date().toISOString(),
      error: null,
      remoteCounts: {
        films: filmsCount,
        lecteurs: lecteursCount,
        sitemap_entries: sitemapCount,
      },
      localCounts,
      hydrating,
      hydrationMessage,
    };
  } catch (err) {
    return {
      configured: true,
      urlHost: cfg.urlHost,
      connected: false,
      lastCheckedAt: new Date().toISOString(),
      error: err instanceof Error ? err.message : 'Erreur réseau Supabase',
      remoteCounts: { films: null, lecteurs: null, sitemap_entries: null },
      localCounts,
      hydrating,
      hydrationMessage,
    };
  }
}

/**
 * Non-blocking cursor-based hydration (id=gt.X, NEVER OFFSET) in 500-row batches,
 * with explicit array cleanup, setImmediate yields, GC calls >200MB, and 380MB RSS circuit breaker.
 */
export async function hydrateFromSupabase(callbacks: {
  onProgress: (p: { films: number; lecteurs: number; sitemap: number; message: string }) => void;
  onLog: (level: 'info' | 'warn' | 'error' | 'success', msg: string) => void;
  gcThresholdMb?: number;
  circuitBreakerMb?: number;
}): Promise<{ abortedByMemoryLimit: boolean; films: number; lecteurs: number; sitemap: number }> {
  const cfg = getSupabaseConfig();
  if (!cfg.configured) {
    return { abortedByMemoryLimit: false, films: 0, lecteurs: 0, sitemap: 0 };
  }

  const gcMb = callbacks.gcThresholdMb ?? MEMORY_GC_THRESHOLD_MB;
  const breakerMb = callbacks.circuitBreakerMb ?? MEMORY_CIRCUIT_BREAKER_MB;
  let filmsLoaded = 0;
  let lecteursLoaded = 0;
  let sitemapLoaded = 0;
  let aborted = false;

  // Lightweight HEAD count pre-check (< 1 KB): skip downloading 100+ MB if local SQLite is already up to date
  try {
    const localCounts = getLocalCounts();
    if (localCounts.films > 0 || localCounts.lecteurs > 0 || localCounts.sitemap_entries > 0) {
      const [rFilms, rLecteurs, rSitemap] = await Promise.all([
        fetchRemoteCount(cfg.url, cfg.key, 'films'),
        fetchRemoteCount(cfg.url, cfg.key, 'lecteurs'),
        (async () => {
          try {
            const r = await fetch(`${cfg.url}/rest/v1/sitemap_entries?select=url&limit=1`, {
              method: 'HEAD',
              headers: getHeaders(cfg.key, { Prefer: 'count=exact' }),
              signal: AbortSignal.timeout(8000),
            });
            const range = r.headers.get('content-range');
            const n = parseInt(range?.split('/')[1] || '', 10);
            return Number.isFinite(n) ? n : null;
          } catch {
            return null;
          }
        })(),
      ]);
      if (
        shouldSkipHydrationByCounts(localCounts, {
          films: rFilms,
          lecteurs: rLecteurs,
          sitemap_entries: rSitemap,
        })
      ) {
        callbacks.onLog(
          'success',
          `Base locale déjà à jour (${localCounts.films} fiches, ${localCounts.lecteurs} lecteurs) — restauration réseau ignorée pour économiser la bande passante.`
        );
        markExistingFilmsAsScanned();
        return {
          abortedByMemoryLimit: false,
          films: localCounts.films,
          lecteurs: localCounts.lecteurs,
          sitemap: localCounts.sitemap_entries,
        };
      }
    }
  } catch {
    // Proceed with normal hydration if pre-check fails
  }

  // 1. Hydrate films via keyset cursor id=gt.X
  let lastFilmId = 0;
  while (true) {
    if (maybeRunGcAndCheckCircuitBreaker(callbacks.onLog, gcMb, breakerMb)) {
      aborted = true;
      break;
    }
    const endpoint = `${cfg.url}/rest/v1/films?select=*&id=gt.${lastFilmId}&order=id.asc&limit=${PAGE_SIZE}`;
    const res = await fetch(endpoint, {
      headers: getHeaders(cfg.key),
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) throw new Error(`Hydratation films HTTP ${res.status}`);
    let rows = (await res.json()) as FilmRecord[];
    if (!Array.isArray(rows) || rows.length === 0) break;

    lastFilmId = Number(rows[rows.length - 1].id);
    insertHydratedFilmsBatch(rows);
    filmsLoaded += rows.length;
    const batchLen = rows.length;
    rows.length = 0; // release reference immediately

    callbacks.onProgress({
      films: filmsLoaded,
      lecteurs: lecteursLoaded,
      sitemap: sitemapLoaded,
      message: `Restauration films (${filmsLoaded})…`,
    });
    await yieldEventLoop();
    if (batchLen < PAGE_SIZE) break;
  }

  // 2. Hydrate sitemap_entries BEFORE lecteurs so sitemap queue is always restored even on 512MB plans
  let lastSitemapUrl: string | null = null;
  while (!aborted) {
    if (maybeRunGcAndCheckCircuitBreaker(callbacks.onLog, gcMb, breakerMb)) {
      aborted = true;
      break;
    }
    const filter = lastSitemapUrl ? `&url=gt.${encodeURIComponent(lastSitemapUrl)}` : '';
    const endpoint = `${cfg.url}/rest/v1/sitemap_entries?select=url,lastmod${filter}&order=url.asc&limit=${PAGE_SIZE}`;
    const res = await fetch(endpoint, {
      headers: getHeaders(cfg.key),
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) throw new Error(`Hydratation sitemap HTTP ${res.status}`);
    let rows = (await res.json()) as Array<{ url: string; lastmod: string | null }>;
    if (!Array.isArray(rows) || rows.length === 0) break;

    lastSitemapUrl = rows[rows.length - 1].url;
    insertSitemapEntriesBatch(rows);
    sitemapLoaded += rows.length;
    const batchLen = rows.length;
    rows.length = 0;

    callbacks.onProgress({
      films: filmsLoaded,
      lecteurs: lecteursLoaded,
      sitemap: sitemapLoaded,
      message: `Restauration sitemap (${sitemapLoaded})…`,
    });
    await yieldEventLoop();
    if (batchLen < PAGE_SIZE) break;
  }

  markExistingFilmsAsScanned();

  // 3. Hydrate lecteurs via keyset cursor id=gt.X
  let lastLecteurId = 0;
  while (!aborted) {
    if (maybeRunGcAndCheckCircuitBreaker(callbacks.onLog, gcMb, breakerMb)) {
      aborted = true;
      break;
    }
    const endpoint = `${cfg.url}/rest/v1/lecteurs?select=*&id=gt.${lastLecteurId}&order=id.asc&limit=${PAGE_SIZE}`;
    const res = await fetch(endpoint, {
      headers: getHeaders(cfg.key),
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) throw new Error(`Hydratation lecteurs HTTP ${res.status}`);
    let rows = (await res.json()) as LecteurRecord[];
    if (!Array.isArray(rows) || rows.length === 0) break;

    lastLecteurId = Number(rows[rows.length - 1].id);
    insertHydratedLecteursBatch(rows);
    lecteursLoaded += rows.length;
    const batchLen = rows.length;
    rows.length = 0;

    callbacks.onProgress({
      films: filmsLoaded,
      lecteurs: lecteursLoaded,
      sitemap: sitemapLoaded,
      message: `Restauration lecteurs (${lecteursLoaded})…`,
    });
    await yieldEventLoop();
    if (batchLen < PAGE_SIZE) break;
  }

  walCheckpointTruncate();
  invalidateStatsCache();
  return {
    abortedByMemoryLimit: aborted,
    films: filmsLoaded,
    lecteurs: lecteursLoaded,
    sitemap: sitemapLoaded,
  };
}

/**
 * Checks in small REST batches whether candidate URLs already exist in Supabase `films`
 * (including trailing-slash variants), preventing re-extraction after redeploy even with
 * SKIP_INITIAL_HYDRATION=true or partial memory hydration.
 */
export async function fetchExistingFilmUrlsInSupabase(urls: string[]): Promise<Set<string>> {
  const existingInputUrls = new Set<string>();
  const cfg = getSupabaseConfig();
  if (!cfg.configured || urls.length === 0) return existingInputUrls;

  // Map every normalized variant (deduplicated) back to the candidate input URL(s)
  const variantToInputs = new Map<string, string[]>();
  const uniqueVariants: string[] = [];
  for (const raw of urls) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const noSlash = trimmed.replace(/\/+$/, '');
    const variants = Array.from(new Set([trimmed, noSlash, `${noSlash}/`]));
    for (const v of variants) {
      const list = variantToInputs.get(v);
      if (list) {
        if (!list.includes(raw)) list.push(raw);
      } else {
        variantToInputs.set(v, [raw]);
        uniqueVariants.push(v);
      }
    }
  }

  const slices: string[][] = [];
  for (let i = 0; i < uniqueVariants.length; i += 35) {
    slices.push(uniqueVariants.slice(i, i + 35));
  }

  let sliceIdx = 0;
  const worker = async () => {
    while (sliceIdx < slices.length) {
      const slice = slices[sliceIdx++];
      const inList = slice.map((u) => `"${u.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`).join(',');
      try {
        const endpoint = `${cfg.url}/rest/v1/films?select=url_source&url_source=in.(${encodeURIComponent(inList)})`;
        const res = await fetch(endpoint, {
          headers: getHeaders(cfg.key),
          signal: AbortSignal.timeout(10000),
        });
        if (!res.ok) continue;
        const rows = (await res.json()) as Array<{ url_source?: string }>;
        if (Array.isArray(rows)) {
          for (const r of rows) {
            if (!r?.url_source) continue;
            const matchedInputs = variantToInputs.get(r.url_source) || [];
            for (const inp of matchedInputs) {
              existingInputUrls.add(inp);
            }
          }
        }
      } catch {
        // Non-fatal: fall back to local SQLite check
      }
    }
  };

  await Promise.all(Array.from({ length: Math.min(4, Math.max(1, slices.length)) }, () => worker()));
  return existingInputUrls;
}

/**
 * Checks in small REST batches whether candidate URLs already exist in Supabase `films`
 * AND actually have at least 1 row in `lecteurs`. URLs with 0 lecteurs are NOT skipped.
 */
export async function fetchExistingFilmUrlsWithLecteursInSupabase(urls: string[]): Promise<Set<string>> {
  const withLecteursUrls = new Set<string>();
  const cfg = getSupabaseConfig();
  if (!cfg.configured || urls.length === 0) return withLecteursUrls;

  const variantToInputs = new Map<string, string[]>();
  const uniqueVariants: string[] = [];
  for (const raw of urls) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const noSlash = trimmed.replace(/\/+$/, '');
    const variants = Array.from(new Set([trimmed, noSlash, `${noSlash}/`]));
    for (const v of variants) {
      const list = variantToInputs.get(v);
      if (list) {
        if (!list.includes(raw)) list.push(raw);
      } else {
        variantToInputs.set(v, [raw]);
        uniqueVariants.push(v);
      }
    }
  }

  const slices: string[][] = [];
  for (let i = 0; i < uniqueVariants.length; i += 30) {
    slices.push(uniqueVariants.slice(i, i + 30));
  }

  let supportsEmbeddedLimit = true;
  let supportsEmbeddedLecteurs = true;
  let sliceIdx = 0;

  const worker = async () => {
    while (sliceIdx < slices.length) {
      const slice = slices[sliceIdx++];
      const inList = buildPostgrestInList(slice);
      try {
        if (supportsEmbeddedLecteurs) {
          const limitParam = supportsEmbeddedLimit ? '&lecteurs.limit=1' : '';
          const endpoint = `${cfg.url}/rest/v1/films?select=id,url_source,lecteurs(id)${limitParam}&url_source=in.(${encodeURIComponent(inList)})`;
          let res = await fetch(endpoint, {
            headers: getHeaders(cfg.key),
            signal: AbortSignal.timeout(10000),
          });
          if (res.status === 400 && supportsEmbeddedLimit) {
            supportsEmbeddedLimit = false;
            res = await fetch(
              `${cfg.url}/rest/v1/films?select=id,url_source,lecteurs(id)&url_source=in.(${encodeURIComponent(inList)})`,
              { headers: getHeaders(cfg.key), signal: AbortSignal.timeout(10000) }
            );
          }
          if (res.status === 400) {
            supportsEmbeddedLecteurs = false;
          } else if (res.ok) {
            const rows = (await res.json()) as Array<{
              id?: number;
              url_source?: string;
              lecteurs?: Array<{ id?: number }>;
            }>;
            if (Array.isArray(rows)) {
              const rowsNeedingFallback: Array<{ id: number; url_source: string }> = [];
              for (const r of rows) {
                if (!r?.url_source) continue;
                if (Array.isArray(r.lecteurs)) {
                  if (r.lecteurs.length > 0) {
                    for (const inp of variantToInputs.get(r.url_source) || []) {
                      withLecteursUrls.add(inp);
                    }
                  }
                } else if (Number.isFinite(Number(r.id))) {
                  rowsNeedingFallback.push({ id: Number(r.id), url_source: r.url_source });
                }
              }
              if (rowsNeedingFallback.length > 0) {
                const filmIdToUrl = new Map(rowsNeedingFallback.map((x) => [x.id, x.url_source]));
                const existingFilmIds = await fetchRemoteFilmIdsHavingLecteurs(cfg, Array.from(filmIdToUrl.keys()));
                for (const fId of existingFilmIds) {
                  const urlSrc = filmIdToUrl.get(fId);
                  if (!urlSrc) continue;
                  for (const inp of variantToInputs.get(urlSrc) || []) {
                    withLecteursUrls.add(inp);
                  }
                }
              }
            }
            continue;
          }
        }

        // Fallback two-step lookup: films -> lecteurs (select=film_id only to minimize egress)
        const fRes = await fetch(
          `${cfg.url}/rest/v1/films?select=id,url_source&url_source=in.(${encodeURIComponent(inList)})`,
          { headers: getHeaders(cfg.key), signal: AbortSignal.timeout(10000) }
        );
        if (!fRes.ok) continue;
        const fRows = (await fRes.json()) as Array<{ id?: number; url_source?: string }>;
        if (!Array.isArray(fRows) || fRows.length === 0) continue;
        const filmIdToUrl = new Map<number, string>();
        for (const r of fRows) {
          if (r?.url_source && Number.isFinite(Number(r.id))) {
            filmIdToUrl.set(Number(r.id), r.url_source);
          }
        }
        if (filmIdToUrl.size === 0) continue;
        const existingFilmIds = await fetchRemoteFilmIdsHavingLecteurs(cfg, Array.from(filmIdToUrl.keys()));
        for (const fId of existingFilmIds) {
          const urlSrc = filmIdToUrl.get(fId);
          if (!urlSrc) continue;
          for (const inp of variantToInputs.get(urlSrc) || []) {
            withLecteursUrls.add(inp);
          }
        }
      } catch {
        // Non-fatal: fall back to local SQLite check
      }
    }
  };

  await Promise.all(Array.from({ length: Math.min(4, Math.max(1, slices.length)) }, () => worker()));
  return withLecteursUrls;
}

/**
 * Bounded keyset-cursor scan of Supabase `films` to find records with 0 `lecteurs`
 * while keeping RAM tiny (only checking `lecteurs(id)` with limit=1 per film).
 */
export async function fetchRemoteZeroLecteurFilms(options: {
  mediaType?: 'anime' | 'all';
  limit?: number;
  maxScan?: number;
  startAfterId?: number;
} = {}): Promise<{
  zeroFilms: ZeroLecteursSampleItem[];
  withLecteursCount: number;
  totalScanned: number;
  nextAfterId: number;
  hasMore: boolean;
}> {
  const cfg = getSupabaseConfig();
  const initialLastId = Math.max(0, options.startAfterId ?? 0);
  if (!cfg.configured) {
    return { zeroFilms: [], withLecteursCount: 0, totalScanned: 0, nextAfterId: initialLastId, hasMore: false };
  }

  const mediaType = options.mediaType === 'all' ? 'all' : 'anime';
  const limit = Math.min(2500, Math.max(1, options.limit ?? 1000));
  const maxScan = Math.min(30000, Math.max(200, options.maxScan ?? 15000));
  const zeroFilms: ZeroLecteursSampleItem[] = [];
  let withLecteursCount = 0;
  let totalScanned = 0;
  let lastId = initialLastId;
  let hitEndOfTable = false;
  let supportsEmbeddedLimit = true;
  let supportsEmbeddedLecteurs = true;
  const typeFilter = mediaType === 'anime' ? '&media_type=eq.anime' : '';

  while (totalScanned < maxScan && zeroFilms.length < limit) {
    if (maybeRunGcAndCheckCircuitBreaker()) break;

    if (supportsEmbeddedLecteurs) {
      const limitParam = supportsEmbeddedLimit ? '&lecteurs.limit=1' : '';
      const endpoint = `${cfg.url}/rest/v1/films?select=id,media_type,titre,titre_serie,code_episode,url_source,lecteurs(id)${limitParam}${typeFilter}&id=gt.${lastId}&order=id.asc&limit=200`;
      let res = await fetchSupabaseWithRetry(endpoint, { method: 'GET', headers: getHeaders(cfg.key) });
      if (res.status === 400 && supportsEmbeddedLimit) {
        supportsEmbeddedLimit = false;
        res = await fetchSupabaseWithRetry(
          `${cfg.url}/rest/v1/films?select=id,media_type,titre,titre_serie,code_episode,url_source,lecteurs(id)${typeFilter}&id=gt.${lastId}&order=id.asc&limit=200`,
          { method: 'GET', headers: getHeaders(cfg.key) }
        );
      }
      if (res.status === 400) {
        supportsEmbeddedLecteurs = false;
      } else if (res.ok) {
        const rows = (await res.json()) as Array<{
          id?: number;
          media_type?: MediaType;
          titre?: string;
          titre_serie?: string;
          code_episode?: string;
          url_source?: string;
          lecteurs?: Array<{ id?: number }>;
        }>;
        if (!Array.isArray(rows) || rows.length === 0) {
          hitEndOfTable = true;
          break;
        }
        lastId = Number(rows[rows.length - 1].id || lastId);
        totalScanned += rows.length;
        for (const r of rows) {
          if (!r?.url_source || !Number.isFinite(Number(r.id))) continue;
          if (Array.isArray(r.lecteurs)) {
            if (r.lecteurs.length === 0) {
              if (zeroFilms.length < limit) {
                zeroFilms.push({
                  id: Number(r.id),
                  media_type: r.media_type || 'anime',
                  titre: String(r.titre || ''),
                  titre_serie: String(r.titre_serie || ''),
                  code_episode: String(r.code_episode || ''),
                  url_source: r.url_source,
                  source: 'supabase',
                });
              }
            } else {
              withLecteursCount++;
            }
          }
        }
        if (rows.length < 200) {
          hitEndOfTable = true;
          break;
        }
        await yieldEventLoop();
        continue;
      } else {
        break;
      }
    }

    // Fallback two-step page scan
    const fRes = await fetchSupabaseWithRetry(
      `${cfg.url}/rest/v1/films?select=id,media_type,titre,titre_serie,code_episode,url_source${typeFilter}&id=gt.${lastId}&order=id.asc&limit=150`,
      { method: 'GET', headers: getHeaders(cfg.key) }
    );
    if (!fRes.ok) break;
    const fRows = (await fRes.json()) as Array<{
      id?: number;
      media_type?: MediaType;
      titre?: string;
      titre_serie?: string;
      code_episode?: string;
      url_source?: string;
    }>;
    if (!Array.isArray(fRows) || fRows.length === 0) {
      hitEndOfTable = true;
      break;
    }
    lastId = Number(fRows[fRows.length - 1].id || lastId);
    totalScanned += fRows.length;
    const ids = fRows.map((r) => Number(r.id)).filter((id) => Number.isFinite(id) && id > 0);
    const lMap = await fetchRemoteLecteursByFilmIds(cfg, ids);
    const filmIdsWithLecteurs = new Set<number>();
    for (const key of lMap.keys()) {
      filmIdsWithLecteurs.add(Number(key.split('::')[0]));
    }
    for (const r of fRows) {
      if (!r?.url_source || !Number.isFinite(Number(r.id))) continue;
      const fid = Number(r.id);
      if (filmIdsWithLecteurs.has(fid)) {
        withLecteursCount++;
      } else if (zeroFilms.length < limit) {
        zeroFilms.push({
          id: fid,
          media_type: r.media_type || 'anime',
          titre: String(r.titre || ''),
          titre_serie: String(r.titre_serie || ''),
          code_episode: String(r.code_episode || ''),
          url_source: r.url_source,
          source: 'supabase',
        });
      }
    }
    if (fRows.length < 150) {
      hitEndOfTable = true;
      break;
    }
    await yieldEventLoop();
  }

  return {
    zeroFilms,
    withLecteursCount,
    totalScanned,
    nextAfterId: lastId,
    hasMore: !hitEndOfTable && totalScanned > 0,
  };
}

const SUPABASE_FETCH_TIMEOUT_MS = 30000;
const SUPABASE_FILMS_CHUNK = 100;
const SUPABASE_LECTEURS_CHUNK = 200;
const MAX_URL_CACHE_SIZE = 5000;

let cachedRemoteBaseUrl = '';
let nextRemoteFilmId = 0;
let nextRemoteLecteurId = 0;
const remoteFilmIdByUrlCache = new Map<string, number>();

function resetRemoteStateIfNeeded(url: string): void {
  if (cachedRemoteBaseUrl !== url) {
    cachedRemoteBaseUrl = url;
    nextRemoteFilmId = 0;
    nextRemoteLecteurId = 0;
    remoteFilmIdByUrlCache.clear();
  }
}

function cacheRemoteFilmId(urlSource: string, remoteId: number): void {
  if (remoteFilmIdByUrlCache.size >= MAX_URL_CACHE_SIZE) {
    remoteFilmIdByUrlCache.clear();
  }
  remoteFilmIdByUrlCache.set(urlSource, remoteId);
}

function buildPostgrestInList(values: string[]): string {
  return values.map((v) => `"${v.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`).join(',');
}

async function fetchSupabaseWithRetry(
  url: string,
  init: RequestInit,
  retries = 2
): Promise<Response> {
  let lastError: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetch(url, {
        ...init,
        signal: AbortSignal.timeout(SUPABASE_FETCH_TIMEOUT_MS),
      });
      if ((res.status === 429 || res.status >= 500) && attempt < retries) {
        await res.text().catch(() => '');
        await new Promise((r) => setTimeout(r, 700 * (attempt + 1)));
        continue;
      }
      return res;
    } catch (err) {
      lastError = err;
      if (attempt < retries) {
        await new Promise((r) => setTimeout(r, 700 * (attempt + 1)));
        continue;
      }
      throw err;
    }
  }
  throw lastError instanceof Error ? lastError : new Error('Erreur réseau Supabase');
}

async function fetchRemoteMaxId(
  cfg: { url: string; key: string },
  table: 'films' | 'lecteurs'
): Promise<number> {
  const res = await fetchSupabaseWithRetry(`${cfg.url}/rest/v1/${table}?select=id&order=id.desc&limit=1`, {
    method: 'GET',
    headers: getHeaders(cfg.key),
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    throw new Error(`Supabase max(id) ${table} HTTP ${res.status}${detail ? ` (${detail.slice(0, 120)})` : ''}`);
  }
  const rows = (await res.json()) as Array<{ id?: number }>;
  return Array.isArray(rows) && rows.length > 0 && Number.isFinite(Number(rows[0].id))
    ? Number(rows[0].id)
    : 0;
}

async function ensureNextRemoteFilmId(cfg: { url: string; key: string }): Promise<number> {
  resetRemoteStateIfNeeded(cfg.url);
  if (nextRemoteFilmId <= 0) {
    nextRemoteFilmId = (await fetchRemoteMaxId(cfg, 'films')) + 1;
  }
  return nextRemoteFilmId;
}

async function ensureNextRemoteLecteurId(cfg: { url: string; key: string }): Promise<number> {
  resetRemoteStateIfNeeded(cfg.url);
  if (nextRemoteLecteurId <= 0) {
    nextRemoteLecteurId = (await fetchRemoteMaxId(cfg, 'lecteurs')) + 1;
  }
  return nextRemoteLecteurId;
}

async function fetchRemoteFilmsByUrls(
  cfg: { url: string; key: string },
  urls: string[]
): Promise<Map<string, number>> {
  const result = new Map<string, number>();
  const uniqueUrls = Array.from(new Set(urls.map((u) => u.trim()).filter(Boolean)));
  for (let i = 0; i < uniqueUrls.length; i += 25) {
    const slice = uniqueUrls.slice(i, i + 25);
    const inList = buildPostgrestInList(slice);
    const endpoint = `${cfg.url}/rest/v1/films?select=id,url_source&url_source=in.(${encodeURIComponent(inList)})`;
    const res = await fetchSupabaseWithRetry(endpoint, {
      method: 'GET',
      headers: getHeaders(cfg.key),
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => '');
      throw new Error(`Supabase lookup films HTTP ${res.status}${detail ? ` (${detail.slice(0, 120)})` : ''}`);
    }
    const rows = (await res.json()) as Array<{ id?: number; url_source?: string }>;
    if (Array.isArray(rows)) {
      for (const r of rows) {
        if (r?.url_source && Number.isFinite(Number(r.id))) {
          const id = Number(r.id);
          result.set(r.url_source, id);
          cacheRemoteFilmId(r.url_source, id);
        }
      }
    }
  }
  return result;
}

async function fetchRemoteFilmIdsHavingLecteurs(
  cfg: { url: string; key: string },
  filmIds: number[]
): Promise<Set<number>> {
  const found = new Set<number>();
  const uniqueIds = Array.from(new Set(filmIds.filter((id) => Number.isFinite(id) && id > 0)));
  for (let i = 0; i < uniqueIds.length; i += 25) {
    const slice = uniqueIds.slice(i, i + 25);
    const endpoint = `${cfg.url}/rest/v1/lecteurs?select=film_id&film_id=in.(${slice.join(',')})&limit=1000`;
    const res = await fetchSupabaseWithRetry(endpoint, {
      method: 'GET',
      headers: getHeaders(cfg.key),
    });
    if (!res.ok) continue;
    const rows = (await res.json()) as Array<{ film_id?: number }>;
    if (Array.isArray(rows)) {
      for (const r of rows) {
        if (Number.isFinite(Number(r?.film_id))) {
          found.add(Number(r.film_id));
        }
      }
    }
  }
  return found;
}

async function fetchRemoteLecteursByFilmIds(
  cfg: { url: string; key: string },
  filmIds: number[]
): Promise<Map<string, { id: number; qualite: string }>> {
  const result = new Map<string, { id: number; qualite: string }>();
  const uniqueIds = Array.from(new Set(filmIds.filter((id) => Number.isFinite(id) && id > 0)));
  for (let i = 0; i < uniqueIds.length; i += 15) {
    const slice = uniqueIds.slice(i, i + 15);
    let lastId = 0;
    while (true) {
      const endpoint = `${cfg.url}/rest/v1/lecteurs?select=id,film_id,url_iframe,qualite&film_id=in.(${slice.join(',')})&id=gt.${lastId}&order=id.asc&limit=1000`;
      const res = await fetchSupabaseWithRetry(endpoint, {
        method: 'GET',
        headers: getHeaders(cfg.key),
      });
      if (!res.ok) {
        const detail = await res.text().catch(() => '');
        throw new Error(`Supabase lookup lecteurs HTTP ${res.status}${detail ? ` (${detail.slice(0, 120)})` : ''}`);
      }
      const rows = (await res.json()) as Array<{
        id?: number;
        film_id?: number;
        url_iframe?: string;
        qualite?: string;
      }>;
      if (!Array.isArray(rows) || rows.length === 0) break;
      for (const r of rows) {
        if (Number.isFinite(Number(r.id)) && Number.isFinite(Number(r.film_id)) && r.url_iframe) {
          result.set(`${Number(r.film_id)}::${r.url_iframe.trim()}`, {
            id: Number(r.id),
            qualite: String(r.qualite || 'Inconnue'),
          });
        }
      }
      lastId = Number(rows[rows.length - 1].id || 0);
      if (rows.length < 1000 || lastId <= 0) break;
    }
  }
  return result;
}

async function upsertFilmsSafe(
  cfg: { url: string; key: string },
  films: FilmRecord[],
  options: { onlyInsertMissing?: boolean } = {}
): Promise<{ remoteIdByUrl: Map<string, number>; uploaded: number }> {
  const remoteIdByUrl = new Map<string, number>();
  if (films.length === 0) return { remoteIdByUrl, uploaded: 0 };

  const filmMap = new Map<string, FilmRecord>();
  for (const f of films) {
    const url = (f?.url_source || '').trim();
    if (url) {
      filmMap.set(url, { ...f, url_source: url });
    }
  }
  const dedupedFilms = Array.from(filmMap.values());
  let uploaded = 0;

  for (let i = 0; i < dedupedFilms.length; i += SUPABASE_FILMS_CHUNK) {
    const slice = dedupedFilms.slice(i, i + SUPABASE_FILMS_CHUNK);
    const existingByUrl = await fetchRemoteFilmsByUrls(
      cfg,
      slice.map((f) => f.url_source)
    );
    for (const [u, rid] of existingByUrl.entries()) {
      remoteIdByUrl.set(u, rid);
    }

    const toPush = options.onlyInsertMissing
      ? slice.filter((f) => !existingByUrl.has(f.url_source))
      : slice;

    if (toPush.length === 0) {
      await yieldEventLoop();
      continue;
    }

    await ensureNextRemoteFilmId(cfg);
    let payload = toPush.map((f) => {
      const existingId = existingByUrl.get(f.url_source);
      const assignedId = existingId ?? nextRemoteFilmId++;
      remoteIdByUrl.set(f.url_source, assignedId);
      cacheRemoteFilmId(f.url_source, assignedId);
      return {
        ...f,
        id: assignedId,
      };
    });

    let res = await fetchSupabaseWithRetry(`${cfg.url}/rest/v1/films?on_conflict=url_source`, {
      method: 'POST',
      headers: getHeaders(cfg.key, { Prefer: 'resolution=merge-duplicates' }),
      body: JSON.stringify(payload),
    });

    if (res.status === 409) {
      // Refresh max(id) and existing URLs if another writer advanced the table
      await res.text().catch(() => '');
      const refreshedExisting = await fetchRemoteFilmsByUrls(
        cfg,
        toPush.map((f) => f.url_source)
      );
      nextRemoteFilmId = (await fetchRemoteMaxId(cfg, 'films')) + 1;
      payload = toPush.map((f) => {
        const existingId = refreshedExisting.get(f.url_source);
        const assignedId = existingId ?? nextRemoteFilmId++;
        remoteIdByUrl.set(f.url_source, assignedId);
        cacheRemoteFilmId(f.url_source, assignedId);
        return {
          ...f,
          id: assignedId,
        };
      });
      res = await fetchSupabaseWithRetry(`${cfg.url}/rest/v1/films?on_conflict=url_source`, {
        method: 'POST',
        headers: getHeaders(cfg.key, { Prefer: 'resolution=merge-duplicates' }),
        body: JSON.stringify(payload),
      });
    }

    if (!res.ok) {
      const detail = await res.text().catch(() => '');
      throw new Error(`Supabase sync films HTTP ${res.status}${detail ? ` (${detail.slice(0, 140)})` : ''}`);
    }
    uploaded += payload.length;
    await yieldEventLoop();
  }

  return { remoteIdByUrl, uploaded };
}

async function resolveRemoteFilmIdsForLecteurs(
  cfg: { url: string; key: string },
  lecteurs: LecteurRecord[],
  knownLocalUrlByFilmId: Map<number, string>,
  knownRemoteIdByUrl: Map<string, number>
): Promise<Map<number, number>> {
  const localToRemoteFilmId = new Map<number, number>();
  const missingLocalFilmIds = Array.from(
    new Set(lecteurs.map((l) => l.film_id).filter((id) => id > 0 && !knownLocalUrlByFilmId.has(id)))
  );

  for (let i = 0; i < missingLocalFilmIds.length; i += 200) {
    const idSlice = missingLocalFilmIds.slice(i, i + 200);
    const placeholders = idSlice.map(() => '?').join(',');
    const rows = db
      .prepare(`SELECT id, url_source FROM films WHERE id IN (${placeholders})`)
      .all(...idSlice) as Array<{ id: number; url_source: string }>;
    for (const r of rows) {
      knownLocalUrlByFilmId.set(Number(r.id), r.url_source.trim());
    }
  }

  const urlsToLookup: string[] = [];
  for (const l of lecteurs) {
    const url = knownLocalUrlByFilmId.get(l.film_id);
    if (!url) continue;
    const known = knownRemoteIdByUrl.get(url) ?? remoteFilmIdByUrlCache.get(url);
    if (known !== undefined) {
      localToRemoteFilmId.set(l.film_id, known);
    } else {
      urlsToLookup.push(url);
    }
  }

  if (urlsToLookup.length > 0) {
    const fetchedMap = await fetchRemoteFilmsByUrls(cfg, urlsToLookup);
    for (const [u, rid] of fetchedMap.entries()) {
      knownRemoteIdByUrl.set(u, rid);
    }
    const stillMissingUrls = Array.from(new Set(urlsToLookup)).filter((u) => !fetchedMap.has(u));
    if (stillMissingUrls.length > 0) {
      const missingFilmRows: FilmRecord[] = [];
      for (let i = 0; i < stillMissingUrls.length; i += 100) {
        const uSlice = stillMissingUrls.slice(i, i + 100);
        const placeholders = uSlice.map(() => '?').join(',');
        const rows = db
          .prepare(`SELECT * FROM films WHERE url_source IN (${placeholders})`)
          .all(...uSlice) as unknown as FilmRecord[];
        missingFilmRows.push(...rows);
      }
      if (missingFilmRows.length > 0) {
        const { remoteIdByUrl } = await upsertFilmsSafe(cfg, missingFilmRows, { onlyInsertMissing: true });
        for (const [u, rid] of remoteIdByUrl.entries()) {
          knownRemoteIdByUrl.set(u, rid);
        }
      }
    }

    for (const l of lecteurs) {
      const url = knownLocalUrlByFilmId.get(l.film_id);
      if (!url) continue;
      const rid = knownRemoteIdByUrl.get(url) ?? remoteFilmIdByUrlCache.get(url);
      if (rid !== undefined) {
        localToRemoteFilmId.set(l.film_id, rid);
      }
    }
  }

  return localToRemoteFilmId;
}

async function upsertLecteursSafe(
  cfg: { url: string; key: string },
  lecteurs: LecteurRecord[],
  knownLocalUrlByFilmId: Map<number, string>,
  knownRemoteIdByUrl: Map<string, number>,
  options: { onlyNewOrChanged?: boolean } = {}
): Promise<number> {
  if (lecteurs.length === 0) return 0;

  const localToRemoteFilmId = await resolveRemoteFilmIdsForLecteurs(
    cfg,
    lecteurs,
    knownLocalUrlByFilmId,
    knownRemoteIdByUrl
  );

  const lecteurMap = new Map<string, LecteurRecord>();
  for (const l of lecteurs) {
    const remoteFilmId = localToRemoteFilmId.get(l.film_id);
    const iframe = (l?.url_iframe || '').trim();
    if (!remoteFilmId || !iframe) continue;
    lecteurMap.set(`${remoteFilmId}::${iframe}`, {
      ...l,
      film_id: remoteFilmId,
      url_iframe: iframe,
    });
  }

  const dedupedLecteurs = Array.from(lecteurMap.values());
  let uploaded = 0;

  for (let i = 0; i < dedupedLecteurs.length; i += SUPABASE_LECTEURS_CHUNK) {
    const slice = dedupedLecteurs.slice(i, i + SUPABASE_LECTEURS_CHUNK);
    const sliceFilmIds = Array.from(new Set(slice.map((l) => l.film_id)));
    const existingByKey = await fetchRemoteLecteursByFilmIds(cfg, sliceFilmIds);

    const toPush = options.onlyNewOrChanged
      ? slice.filter((l) => {
          const existing = existingByKey.get(`${l.film_id}::${l.url_iframe}`);
          return !existing || existing.qualite !== l.qualite;
        })
      : slice;

    if (toPush.length === 0) {
      await yieldEventLoop();
      continue;
    }

    await ensureNextRemoteLecteurId(cfg);
    let payload = toPush.map((l) => {
      const existing = existingByKey.get(`${l.film_id}::${l.url_iframe}`);
      return {
        ...l,
        id: existing ? existing.id : nextRemoteLecteurId++,
      };
    });

    let res = await fetchSupabaseWithRetry(`${cfg.url}/rest/v1/lecteurs?on_conflict=film_id,url_iframe`, {
      method: 'POST',
      headers: getHeaders(cfg.key, { Prefer: 'resolution=merge-duplicates' }),
      body: JSON.stringify(payload),
    });

    if (res.status === 409) {
      await res.text().catch(() => '');
      const refreshedExisting = await fetchRemoteLecteursByFilmIds(cfg, sliceFilmIds);
      nextRemoteLecteurId = (await fetchRemoteMaxId(cfg, 'lecteurs')) + 1;
      payload = toPush.map((l) => {
        const existing = refreshedExisting.get(`${l.film_id}::${l.url_iframe}`);
        return {
          ...l,
          id: existing ? existing.id : nextRemoteLecteurId++,
        };
      });
      res = await fetchSupabaseWithRetry(`${cfg.url}/rest/v1/lecteurs?on_conflict=film_id,url_iframe`, {
        method: 'POST',
        headers: getHeaders(cfg.key, { Prefer: 'resolution=merge-duplicates' }),
        body: JSON.stringify(payload),
      });
    }

    if (!res.ok) {
      const detail = await res.text().catch(() => '');
      throw new Error(`Supabase sync lecteurs HTTP ${res.status}${detail ? ` (${detail.slice(0, 140)})` : ''}`);
    }
    uploaded += payload.length;
    await yieldEventLoop();
  }

  return uploaded;
}

export async function pushFilmsAndLecteursToSupabase(
  films: FilmRecord[],
  lecteurs: LecteurRecord[]
): Promise<void> {
  const cfg = getSupabaseConfig();
  if (!cfg.configured) return;

  const localUrlByFilmId = new Map<number, string>();
  for (const f of films) {
    if (f?.id && f?.url_source) {
      localUrlByFilmId.set(f.id, f.url_source.trim());
    }
  }

  const { remoteIdByUrl } = await upsertFilmsSafe(cfg, films);
  await upsertLecteursSafe(cfg, lecteurs, localUrlByFilmId, remoteIdByUrl);
}

export async function pushSitemapBatchToSupabase(
  entries: Array<{ url: string; lastmod: string | null }>
): Promise<void> {
  const cfg = getSupabaseConfig();
  if (!cfg.configured || entries.length === 0) return;

  for (let i = 0; i < entries.length; i += 500) {
    const slice = entries.slice(i, i + 500);
    const res = await fetchSupabaseWithRetry(`${cfg.url}/rest/v1/sitemap_entries?on_conflict=url`, {
      method: 'POST',
      headers: getHeaders(cfg.key, { Prefer: 'resolution=merge-duplicates' }),
      body: JSON.stringify(slice),
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => '');
      throw new Error(`Supabase sync sitemap HTTP ${res.status}${detail ? ` (${detail.slice(0, 120)})` : ''}`);
    }
    await yieldEventLoop();
  }
}

/**
 * Streams all local SQLite records in bounded cursor batches to Supabase without loading full DB in RAM.
 * Resolves remote film IDs via url_source and avoids PK/FK collisions when local SQLite and Supabase diverge.
 */
export async function fullSyncLocalToSupabase(
  onLog: (level: 'info' | 'warn' | 'error' | 'success', msg: string) => void,
  options?: {
    onProgress?: (processed: number, total: number, currentItem: string) => void;
    waitIfPausedOrStopped?: () => Promise<boolean>;
  }
): Promise<{ filmsSynced: number; lecteursSynced: number; sitemapSynced: number }> {
  const cfg = getSupabaseConfig();
  if (!cfg.configured) {
    throw new Error('Supabase non configuré (SUPABASE_URL ou SUPABASE_SERVICE_ROLE_KEY manquant).');
  }

  resetRemoteStateIfNeeded(cfg.url);

  const counts = getLocalCounts();
  const grandTotal = Math.max(1, counts.films + counts.lecteurs + counts.sitemap_entries);
  let totalProcessed = 0;

  options?.onProgress?.(
    0,
    grandTotal,
    `Étape 1/3 · Fiches : 0 / ${counts.films}`
  );

  let filmsScanned = 0;
  let filmsUploaded = 0;
  let filmErrors = 0;
  let lastFilmId = 0;
  const localUrlByFilmId = new Map<number, string>();
  const remoteIdByUrl = new Map<string, number>();

  while (true) {
    if (options?.waitIfPausedOrStopped && (await options.waitIfPausedOrStopped())) break;
    const batch = db
      .prepare('SELECT * FROM films WHERE id > ? ORDER BY id ASC LIMIT 200')
      .all(lastFilmId) as unknown as FilmRecord[];
    if (batch.length === 0) break;
    lastFilmId = batch[batch.length - 1].id;

    if (localUrlByFilmId.size > MAX_URL_CACHE_SIZE) localUrlByFilmId.clear();
    if (remoteIdByUrl.size > MAX_URL_CACHE_SIZE) remoteIdByUrl.clear();
    for (const f of batch) {
      localUrlByFilmId.set(f.id, f.url_source.trim());
    }

    try {
      const { remoteIdByUrl: resolved, uploaded } = await upsertFilmsSafe(cfg, batch, { onlyInsertMissing: true });
      for (const [u, rid] of resolved.entries()) {
        remoteIdByUrl.set(u, rid);
      }
      filmsUploaded += uploaded;
    } catch (err) {
      filmErrors++;
      onLog('warn', `Lot films (id <= ${lastFilmId}) ignoré après échec : ${err instanceof Error ? err.message : 'erreur'}`);
    }

    filmsScanned += batch.length;
    totalProcessed += batch.length;
    options?.onProgress?.(
      totalProcessed,
      grandTotal,
      `Étape 1/3 · Fiches : ${filmsScanned} / ${counts.films} (+${filmsUploaded} envoyées)`
    );
    if (filmsScanned % 2000 === 0) {
      if (typeof (globalThis as { gc?: () => void }).gc === 'function' && getRssMb() > MEMORY_GC_THRESHOLD_MB) {
        (globalThis as { gc: () => void }).gc();
      }
      onLog('info', `Synchronisation films : ${filmsScanned} vérifiées (${filmsUploaded} ajoutées sur Supabase)…`);
    }
    await yieldEventLoop();
  }
  onLog('info', `Synchronisation Supabase : ${filmsScanned} fiches vérifiées, ${filmsUploaded} ajoutées.`);

  let lecteursScanned = 0;
  let lecteursUploaded = 0;
  let lecteurErrors = 0;
  let lastLecteurId = 0;
  while (true) {
    if (options?.waitIfPausedOrStopped && (await options.waitIfPausedOrStopped())) break;
    const batch = db
      .prepare('SELECT * FROM lecteurs WHERE id > ? ORDER BY id ASC LIMIT 250')
      .all(lastLecteurId) as unknown as LecteurRecord[];
    if (batch.length === 0) break;
    lastLecteurId = batch[batch.length - 1].id;

    if (localUrlByFilmId.size > MAX_URL_CACHE_SIZE) localUrlByFilmId.clear();
    if (remoteIdByUrl.size > MAX_URL_CACHE_SIZE) remoteIdByUrl.clear();

    try {
      lecteursUploaded += await upsertLecteursSafe(cfg, batch, localUrlByFilmId, remoteIdByUrl, {
        onlyNewOrChanged: true,
      });
    } catch (err) {
      lecteurErrors++;
      onLog('warn', `Lot lecteurs (id <= ${lastLecteurId}) ignoré après échec : ${err instanceof Error ? err.message : 'erreur'}`);
    }

    lecteursScanned += batch.length;
    totalProcessed += batch.length;
    options?.onProgress?.(
      totalProcessed,
      grandTotal,
      `Étape 2/3 · Lecteurs : ${lecteursScanned} / ${counts.lecteurs} (+${lecteursUploaded} envoyés)`
    );
    if (lecteursScanned % 10000 === 0) {
      if (typeof (globalThis as { gc?: () => void }).gc === 'function' && getRssMb() > MEMORY_GC_THRESHOLD_MB) {
        (globalThis as { gc: () => void }).gc();
      }
      onLog('info', `Synchronisation lecteurs : ${lecteursScanned} vérifiés (${lecteursUploaded} envoyés vers Supabase)…`);
    }
    await yieldEventLoop();
  }
  onLog('info', `Synchronisation Supabase : ${lecteursScanned} lecteurs vérifiés, ${lecteursUploaded} envoyés.`);

  let sitemapScanned = 0;
  let sitemapSynced = 0;
  let lastUrl = '';
  while (true) {
    if (options?.waitIfPausedOrStopped && (await options.waitIfPausedOrStopped())) break;
    const batch = db
      .prepare('SELECT url, lastmod FROM sitemap_entries WHERE url > ? ORDER BY url ASC LIMIT 500')
      .all(lastUrl) as Array<{ url: string; lastmod: string | null }>;
    if (batch.length === 0) break;
    lastUrl = batch[batch.length - 1].url;
    try {
      await pushSitemapBatchToSupabase(batch);
      sitemapSynced += batch.length;
    } catch (err) {
      onLog('warn', `Lot sitemap ignoré après échec : ${err instanceof Error ? err.message : 'erreur'}`);
    }
    sitemapScanned += batch.length;
    totalProcessed += batch.length;
    options?.onProgress?.(
      totalProcessed,
      grandTotal,
      `Étape 3/3 · Sitemap : ${sitemapScanned} / ${counts.sitemap_entries}`
    );
    await yieldEventLoop();
  }

  const errSummary =
    filmErrors > 0 || lecteurErrors > 0 ? ` (${filmErrors + lecteurErrors} lot(s) en erreur)` : '';
  onLog(
    filmErrors > 0 || lecteurErrors > 0 ? 'warn' : 'success',
    `Synchronisation complète terminée : +${filmsUploaded} fiches, +${lecteursUploaded} lecteurs, ${sitemapSynced} URLs vérifiées${errSummary}.`
  );

  return { filmsSynced: filmsUploaded, lecteursSynced: lecteursUploaded, sitemapSynced };
}

export function getSupabaseSchemaSql(): string {
  return `-- Schéma PostgreSQL / Supabase identique à SQLite MediaIndex (I-fram-detec)
CREATE TABLE IF NOT EXISTS public.films (
  id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  media_type TEXT NOT NULL CHECK (media_type IN ('film', 'serie', 'anime')),
  titre TEXT NOT NULL,
  titre_serie TEXT NOT NULL DEFAULT '',
  saison INTEGER NOT NULL DEFAULT 0,
  episode INTEGER NOT NULL DEFAULT 0,
  code_episode TEXT NOT NULL DEFAULT '',
  annee INTEGER,
  slug TEXT NOT NULL DEFAULT '',
  cle_tri TEXT NOT NULL DEFAULT '',
  tmdb_id TEXT,
  url_source TEXT NOT NULL UNIQUE,
  lastmod TEXT,
  date_ajout TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public.lecteurs (
  id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  film_id BIGINT NOT NULL REFERENCES public.films(id) ON DELETE CASCADE,
  nom_serveur TEXT NOT NULL,
  fournisseur TEXT NOT NULL,
  langue TEXT NOT NULL DEFAULT 'Inconnue',
  qualite TEXT NOT NULL DEFAULT 'Inconnue',
  url_iframe TEXT NOT NULL,
  statut TEXT NOT NULL DEFAULT 'actif',
  date_verification TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(film_id, url_iframe)
);

CREATE TABLE IF NOT EXISTS public.sitemap_entries (
  url TEXT PRIMARY KEY,
  lastmod TEXT,
  discovered_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_films_url_source ON public.films(url_source);
CREATE INDEX IF NOT EXISTS idx_films_media_type_id ON public.films(media_type, id);
CREATE INDEX IF NOT EXISTS idx_films_cle_tri ON public.films(cle_tri);
CREATE INDEX IF NOT EXISTS idx_films_serie_saison_ep ON public.films(titre_serie, saison, episode);
CREATE INDEX IF NOT EXISTS idx_lecteurs_film_statut ON public.lecteurs(film_id, statut);
CREATE INDEX IF NOT EXISTS idx_lecteurs_film_date ON public.lecteurs(film_id, date_verification);
CREATE INDEX IF NOT EXISTS idx_lecteurs_qualite ON public.lecteurs(qualite);

CREATE OR REPLACE VIEW public.catalogue_complet AS
SELECT
  f.id AS film_id,
  f.media_type,
  f.titre,
  f.titre_serie,
  f.saison,
  f.episode,
  f.code_episode,
  f.annee,
  f.slug,
  f.tmdb_id,
  f.url_source,
  l.id AS lecteur_id,
  l.nom_serveur,
  l.fournisseur,
  l.langue,
  l.qualite,
  l.url_iframe,
  l.statut,
  l.date_verification
FROM public.films f
JOIN public.lecteurs l ON l.film_id = f.id
ORDER BY f.media_type ASC, f.titre_serie ASC, f.saison ASC, f.episode ASC, l.id ASC;

GRANT USAGE ON SCHEMA public TO postgres, anon, authenticated, service_role;
GRANT ALL PRIVILEGES ON ALL TABLES IN SCHEMA public TO postgres, service_role;
GRANT ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA public TO postgres, service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO postgres, service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON SEQUENCES TO postgres, service_role;`;
}
