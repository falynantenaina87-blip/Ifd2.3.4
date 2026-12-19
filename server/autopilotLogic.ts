import { validateExternalUrl } from './normalizer.ts';

export const FOUR_HOURS_SECONDS = 4 * 3600; // 14 400 s
const MIN_AUTO_SITEMAP_REFRESH_MS = 15 * 60_000;
const CLOCK_JITTER_TOLERANCE_MS = 60_000;
const LEGACY_EMPTY_QUEUE_REFRESH_MS = 86_400_000;

export function isDirectSitemapXmlUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl.trim());
    return /\.(?:xml|xml\.gz)$/i.test(parsed.pathname);
  } catch {
    return /\.(?:xml|xml\.gz)(?:[?#]|$)/i.test(rawUrl.trim());
  }
}

export function normalizeSourceEntryUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';
  if (isDirectSitemapXmlUrl(trimmed)) {
    return trimmed;
  }
  return trimmed.replace(/\/+$/, '');
}

/**
 * Parses one or more comma/newline/whitespace-separated source site or sitemap XML URLs,
 * validates each external URL against SSRF, and deduplicates them.
 */
export function parseSitemapSourceList(
  inputs: Array<string | undefined | null>,
  opts: { strict?: boolean } = {}
): string[] {
  const seen = new Set<string>();
  const result: string[] = [];

  for (const block of inputs) {
    if (!block) continue;
    const tokens = String(block)
      .split(/[\n\r,;]+|\s+/g)
      .map((t) => t.trim())
      .filter(Boolean);

    for (const token of tokens) {
      const normalized = normalizeSourceEntryUrl(token);
      if (!normalized) continue;

      try {
        validateExternalUrl(normalized);
      } catch (err) {
        if (opts.strict) {
          throw err;
        }
        continue;
      }

      const key = normalized.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        result.push(normalized);
      }
    }
  }

  return result;
}

export function shouldRefreshSitemapsOnCycle(params: {
  hasSources: boolean;
  sitemapEntriesCount: number;
  incompleteSitemap: boolean;
  pendingCount: number;
  lastDiscoveryAtIso?: string | null;
  nowMs?: number;
  intervalSeconds: number;
  sitemapRefreshEnabled: boolean;
  forceSitemapRefresh?: boolean;
}): boolean {
  if (!params.hasSources) return false;
  if (params.forceSitemapRefresh) return true;
  if (params.sitemapEntriesCount === 0 || params.incompleteSitemap) return true;

  const nowMs = params.nowMs ?? Date.now();
  const lastDiscMs = params.lastDiscoveryAtIso ? Date.parse(params.lastDiscoveryAtIso) : 0;
  const ageMs = Number.isFinite(lastDiscMs) && lastDiscMs > 0 ? Math.max(0, nowMs - lastDiscMs) : Infinity;

  if (!params.sitemapRefreshEnabled) {
    return params.pendingCount === 0 && ageMs >= LEGACY_EMPTY_QUEUE_REFRESH_MS;
  }

  const intervalMs = Math.max(1000, params.intervalSeconds * 1000);
  // If user configured a >= 15 min cycle (e.g. 4h = 14400s), refresh sitemaps on every cycle
  // with a 60s tolerance for timer drift. For rapid drain cycles (< 15 min), wait >= 15 min
  // unless queue is empty.
  const effectiveMinRefreshMs =
    intervalMs >= MIN_AUTO_SITEMAP_REFRESH_MS
      ? Math.max(MIN_AUTO_SITEMAP_REFRESH_MS - CLOCK_JITTER_TOLERANCE_MS, Math.min(intervalMs, FOUR_HOURS_SECONDS * 1000) - CLOCK_JITTER_TOLERANCE_MS)
      : params.pendingCount === 0
        ? MIN_AUTO_SITEMAP_REFRESH_MS
        : MIN_AUTO_SITEMAP_REFRESH_MS;

  return ageMs >= effectiveMinRefreshMs;
}

export function getAutoUpdate4hPatch(sitemapUrls?: string): {
  enabled: true;
  interval_seconds: number;
  sitemap_refresh_enabled: true;
  sitemap_urls?: string;
} {
  return {
    enabled: true,
    interval_seconds: FOUR_HOURS_SECONDS,
    sitemap_refresh_enabled: true,
    ...(sitemapUrls !== undefined ? { sitemap_urls: sitemapUrls } : {}),
  };
}

/**
 * Avoids re-downloading tens/hundreds of MB from Supabase at startup when the
 * local SQLite database already holds >= 99% of remote films, lecteurs, and sitemap rows.
 */
export function shouldSkipHydrationByCounts(
  local: { films: number; lecteurs: number; sitemap_entries: number },
  remote: { films: number | null; lecteurs: number | null; sitemap_entries: number | null }
): boolean {
  if (remote.films === null || remote.lecteurs === null || remote.sitemap_entries === null) {
    return false;
  }
  const hasRemoteData = remote.films > 0 || remote.lecteurs > 0 || remote.sitemap_entries > 0;
  if (!hasRemoteData) return true;

  const filmsCovered = remote.films === 0 || local.films >= Math.floor(remote.films * 0.99);
  const lecteursCovered = remote.lecteurs === 0 || local.lecteurs >= Math.floor(remote.lecteurs * 0.99);
  const sitemapCovered =
    remote.sitemap_entries === 0 || local.sitemap_entries >= Math.floor(remote.sitemap_entries * 0.99);

  return filmsCovered && lecteursCovered && sitemapCovered;
}

