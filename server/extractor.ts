import * as cheerio from 'cheerio';
import type {
  ExtractedMediaResult,
  ExtractedPlayerCandidate,
  HostSelectOption,
  LangueType,
  MediaFilterMode,
  QualiteType,
} from './types.ts';
import {
  cleanSeoTitle,
  deduplicatePlayers,
  normalizeLanguage,
  normalizeMediaMetadata,
  normalizeProvider,
  normalizeQuality,
  normalizeServerName,
  validateExternalUrl,
} from './normalizer.ts';

export interface ParsedSitemapResult {
  subSitemaps: string[];
  entries: Array<{ url: string; lastmod: string | null }>;
}

const IGNORED_IFRAME_HOST_FRAGMENTS = [
  'googletagmanager.com',
  'google-analytics.com',
  'www.google.com',
  'google.com/search',
  'schema.org',
  'facebook.com/plugins',
  'disqus.com',
  'recaptcha',
  'hcaptcha.com',
  'challenges.cloudflare.com',
  'doubleclick.net',
  'googlesyndication.com',
  'youtube.com',
  'youtube-nocookie.com',
  'youtu.be',
  'player.vimeo.com',
  'vimeo.com/video',
  'dailymotion.com/embed/video',
];

const EDITORIAL_URL_PATTERNS = [
  /\/(?:category|categories|categorie|tag|tags|genre|genres|actor|acteurs|author|page|wp-content|wp-includes|feed|comments|contact|dmca|about|a-propos|mentions-legales|politique)(?:\/|\?|$)/i,
  /\/(?:login|register|account|profil|recherche|search)(?:\/|\?|$)/i,
];

const DEAD_PAGE_PATTERNS = [
  /video\s+(?:not\s+found|has\s+been\s+removed|was\s+deleted|is\s+no\s+longer\s+available|does\s+not\s+exist)/i,
  /file\s+(?:was\s+deleted|not\s+found|has\s+expired|is\s+no\s+longer\s+available)/i,
  /this\s+video\s+is\s+unavailable/i,
  /le\s+fichier\s+a\s+été\s+supprimé/i,
  /vidéo\s+introuvable|vidéo\s+supprimée/i,
  /404\s*[-–:]?\s*not\s+found/i,
  /media\s+not\s+found/i,
];

function resolveSafeUrl(candidate: string, baseUrl: string): string | null {
  const raw = (candidate || '').trim();
  if (!raw || raw.startsWith('javascript:') || raw.startsWith('data:') || raw === '#' || raw === 'about:blank') {
    return null;
  }
  try {
    const normalized = raw.startsWith('//') ? `https:${raw}` : raw;
    const u = new URL(normalized, baseUrl);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    const lower = u.href.toLowerCase();
    if (IGNORED_IFRAME_HOST_FRAGMENTS.some((frag) => lower.includes(frag))) {
      return null;
    }
    return u.href;
  } catch {
    return null;
  }
}

function decodeXmlEntities(raw: string): string {
  const unwrapped = raw.replace(/^<!\[CDATA\[([\s\S]*?)\]\]>$/i, '$1').trim();
  if (!unwrapped.includes('&')) return unwrapped;
  return unwrapped
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, num) => String.fromCharCode(Number(num)))
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
}

function extractFirstXmlTag(block: string, tagName: string): string {
  const re = new RegExp(`<(?:[a-z0-9_-]+:)?${tagName}\\b[^>]*>([\\s\\S]*?)<\\/(?:[a-z0-9_-]+:)?${tagName}>`, 'i');
  const m = re.exec(block);
  return m ? decodeXmlEntities(m[1]) : '';
}

const MAX_SITEMAP_SUB_ITEMS = 5_000;
const MAX_SITEMAP_URL_ENTRIES = 100_000;

export function parseSitemapXml(
  xmlString: string,
  baseUrl: string,
  opts: { maxSubSitemaps?: number; maxEntries?: number } = {}
): ParsedSitemapResult {
  const subSitemaps: string[] = [];
  const entries: Array<{ url: string; lastmod: string | null }> = [];
  const maxSubs = opts.maxSubSitemaps ?? MAX_SITEMAP_SUB_ITEMS;
  const maxEntries = opts.maxEntries ?? MAX_SITEMAP_URL_ENTRIES;

  // Lightweight streaming tag scan: avoids building multi-MB cheerio DOM trees in Node heap
  const sitemapRe = /<(?:[a-z0-9_-]+:)?sitemap\b[^>]*>([\s\S]*?)<\/(?:[a-z0-9_-]+:)?sitemap>/gi;
  let smMatch: RegExpExecArray | null;
  while (subSitemaps.length < maxSubs && (smMatch = sitemapRe.exec(xmlString)) !== null) {
    const loc = extractFirstXmlTag(smMatch[1], 'loc');
    if (loc) {
      const resolved = resolveSafeUrl(loc, baseUrl);
      if (resolved) subSitemaps.push(resolved);
    }
  }

  const urlRe = /<(?:[a-z0-9_-]+:)?url\b[^>]*>([\s\S]*?)<\/(?:[a-z0-9_-]+:)?url>/gi;
  let urlMatch: RegExpExecArray | null;
  while (entries.length < maxEntries && (urlMatch = urlRe.exec(xmlString)) !== null) {
    const block = urlMatch[1];
    const loc = extractFirstXmlTag(block, 'loc');
    if (!loc) continue;
    const resolved = resolveSafeUrl(loc, baseUrl);
    if (!resolved) continue;
    const lastmodRaw = extractFirstXmlTag(block, 'lastmod');
    entries.push({ url: resolved, lastmod: lastmodRaw || null });
  }

  return { subSitemaps, entries };
}

const CHILD_EPISODE_SUFFIX_RE = /(saison|season|episode|chapitre|ep-?\d|s\d+e\d+|\d+)/i;

const NON_FILM_URL_RE =
  /\/s-tv\/|\/series?\/|\/animes?\/|-serie-|-saison-\d+|-episode-|\bs\d{1,2}e\d{1,3}\b/i;

export function isLikelyNonFilmUrl(rawUrl: string): boolean {
  let target = (rawUrl || '').trim();
  if (!target) return false;
  try {
    const parsed = new URL(target);
    target = `${parsed.pathname}${parsed.search}`;
  } catch {
    // Keep raw string
  }
  return NON_FILM_URL_RE.test(target);
}

/**
 * Excludes editorial/category pages and parent showcase pages when episode/chapter URLs exist under them.
 * In `films_only` mode, also excludes URLs clearly identifying series/animes/seasons/episodes
 * WITHOUT requiring `-film-` in the URL and WITHOUT rejecting old `<lastmod>` release dates.
 * Runs in O(N) via parent-prefix Set lookup so large sitemaps never block Node's event loop.
 */
export function filterSitemapEntries(
  entries: Array<{ url: string; lastmod: string | null }>,
  opts: { mediaFilter?: MediaFilterMode } = {}
): Array<{ url: string; lastmod: string | null }> {
  const filmsOnly = opts.mediaFilter === 'films_only';
  const uniqueMap = new Map<string, { entry: { url: string; lastmod: string | null }; norm: string }>();
  const normSet = new Set<string>();

  for (const item of entries) {
    const trimmed = item.url.replace(/\/+$/, '');
    if (!trimmed) continue;
    if (EDITORIAL_URL_PATTERNS.some((re) => re.test(trimmed))) continue;
    if (filmsOnly && isLikelyNonFilmUrl(item.url)) continue;
    try {
      const u = new URL(item.url);
      if (u.pathname === '/' || u.pathname === '') continue;
    } catch {
      continue;
    }
    if (!uniqueMap.has(item.url)) {
      const norm = trimmed.toLowerCase();
      uniqueMap.set(item.url, { entry: item, norm });
      normSet.add(norm);
    }
  }

  const parentUrlsToExclude = new Set<string>();
  for (const { norm } of uniqueMap.values()) {
    const schemeIdx = norm.indexOf('://');
    if (schemeIdx === -1) continue;
    const firstPathSlash = norm.indexOf('/', schemeIdx + 3);
    if (firstPathSlash === -1) continue;

    let pos = norm.indexOf('/', firstPathSlash + 1);
    while (pos !== -1) {
      const prefix = norm.slice(0, pos);
      if (normSet.has(prefix) && CHILD_EPISODE_SUFFIX_RE.test(norm.slice(pos))) {
        parentUrlsToExclude.add(prefix);
      }
      pos = norm.indexOf('/', pos + 1);
    }
  }

  const result: Array<{ url: string; lastmod: string | null }> = [];
  for (const { entry, norm } of uniqueMap.values()) {
    if (!parentUrlsToExclude.has(norm)) {
      result.push(entry);
    }
  }
  return result;
}

const NON_MEDIA_SITEMAP_RE =
  /\/(?:category|categories|tag|post_tag|tags|genre|genres|author|users|page|wp-sitemap-users|wp-sitemap-taxonomies|wp-manga-genre|wp-manga-release|wp-manga-author|wp-manga-artist)[^/]*\.xml/i;
const CHAPTER_EPISODE_SITEMAP_RE = /(?:chapters?|episodes?)-sitemap\d*\.xml/i;
const MOVIE_FILM_SITEMAP_RE = /(?:movies?|films?)-sitemap\d*\.xml/i;
const NON_FILM_SITEMAP_RE = /(?:chapters?|episodes?|series?|animes?|doramas?|tvshows?|seasons?)-sitemap\d*\.xml/i;

/**
 * Drops taxonomy/editorial sitemaps and sorts episode/chapter sitemaps first,
 * film/post sitemaps second, and series/anime overview sitemaps third.
 * In `films_only` mode: if the index separates movie sitemaps from series/episode sitemaps,
 * keep ONLY movie/film sitemaps; if generic sitemaps exist (e.g. sitemap-1.xml), keep them.
 */
export function prioritizeAndFilterSubSitemaps(
  subSitemaps: string[],
  opts: { mediaFilter?: MediaFilterMode } = {}
): string[] {
  const unique = Array.from(new Set(subSitemaps));
  let candidates = unique.filter((u) => !NON_MEDIA_SITEMAP_RE.test(u));

  if (opts.mediaFilter === 'films_only') {
    const movieOnly = candidates.filter((u) => MOVIE_FILM_SITEMAP_RE.test(u));
    if (movieOnly.length > 0) {
      return movieOnly;
    }
    candidates = candidates.filter((u) => !NON_FILM_SITEMAP_RE.test(u));
    return candidates.sort((a, b) => {
      const score = (u: string) => {
        if (MOVIE_FILM_SITEMAP_RE.test(u)) return 0;
        if (/(?:post|video)-sitemap/i.test(u)) return 1;
        return 2;
      };
      return score(a) - score(b);
    });
  }

  return candidates.sort((a, b) => {
    const score = (u: string) => {
      if (CHAPTER_EPISODE_SITEMAP_RE.test(u)) return 0;
      if (/(?:film|movie|post|video)-sitemap/i.test(u)) return 1;
      return 2;
    };
    return score(a) - score(b);
  });
}

const TRAILER_CONTEXT_RE = /\b(trailer|bande[-_\s]?annonce|teaser|promo|preview)\b/i;
const DOWNLOAD_LINK_RE = /\/engine\/(?:go|download)\.php\b/i;
const DOWNLOAD_TEXT_RE = /t[eé]l[eé]charg(?:er|ement)/i;
const NON_PLAYER_URL_RE =
  /\.(?:js|css|png|jpe?g|gif|webp|svg|ico|woff2?|ttf|eot|otf|json|xml|txt|pdf)(?:[?#]|$)|\/(?:wp-content|wp-includes|wp-admin|wp-json|feed|comments)\b|\/engine\/(?:go|download)\.php\b/i;
const EMBED_LIKE_URL_RE =
  /\/(?:embed[^/]*|e|v|f|d|s|w|player|lecteur|video|stream|watch)\/|embed-[a-z0-9_-]+|shell\.php\?videoid=|video_ext\.php/i;
const IGNORED_SCRIPT_URL_HOSTS_RE =
  /(?:^|\.)(?:jquery\.com|getbootstrap\.com|cdnjs\.cloudflare\.com|cdn\.jsdelivr\.net|unpkg\.com|fonts\.googleapis\.com|fonts\.gstatic\.com|ajax\.googleapis\.com|google\.com|gstatic\.com|w3\.org|schema\.org|wordpress\.org|gravatar\.com|twitter\.com|x\.com|instagram\.com|tiktok\.com|discord\.gg|discord\.com|t\.me)$/i;

const KNOWN_DIRECT_PLAYER_HOSTS_RE =
  /(?:^|\.)(?:vidzy\.[a-z]+|uqload\.[a-z]+|mixdrop\.[a-z]+|filemoon\.[a-z]+|fsvid\.[a-z]+|voe\.[a-z]+|dood\.[a-z]+|doodstream\.[a-z]+|doodcdn\.[a-z]+|vidmoly\.[a-z]+|sendvid\.[a-z]+|sibnet\.[a-z]+|streamtape\.[a-z]+|luluvdo\.[a-z]+|streamwish\.[a-z]+|vidhide\.[a-z]+|mp4upload\.[a-z]+|netu\.[a-z]+|ok\.ru|my\.mail\.ru)$/i;
const DLE_REDIRECTOR_HOSTS_RE =
  /(?:^|\.)(?:kokoflix\.[a-z]+|trakx\.[a-z]+|api\.moviez\.[a-z]+)$/i;

export function isDleFilmApiUrl(url: string): boolean {
  return /\/engine\/ajax\/film_api\.php\b/i.test(url);
}

/**
 * Extracts DataLife Engine (DLE) newsid from french-stream.net-style URLs or HTML.
 */
export function extractDleNewsId(pageUrl: string, html = ''): string | null {
  const urlMatch =
    (pageUrl || '').match(/[?&]newsid=(\d{2,12})/i) ||
    (pageUrl || '').match(/\/(\d{2,12})-[^/?#]+\.html/i);
  if (urlMatch) return urlMatch[1];

  const htmlMatch =
    (html || '').match(/\bid=["'](?:frate|ps|ms|vote-num-id)-(\d{2,12})["']/i) ||
    (html || '').match(/\bnews_id\s*=\s*["']?(\d{2,12})/i) ||
    (html || '').match(/\(\s*['"]plus['"]\s*,\s*['"](\d{2,12})['"]\s*\)/i);
  if (htmlMatch) return htmlMatch[1];

  return null;
}

function capitalizeKey(raw: string): string {
  const cleaned = (raw || '').trim();
  if (!cleaned) return 'Lecteur';
  return cleaned.charAt(0).toUpperCase() + cleaned.slice(1).toLowerCase();
}

function mapDleLangKey(rawKey: string, globalLang?: LangueType): { lang: LangueType; variantLabel: string } {
  const k = (rawKey || '').trim().toLowerCase();
  if (k === 'default') {
    const fallback = globalLang && globalLang !== 'Inconnue' ? globalLang : 'VF';
    return { lang: 'VF', variantLabel: fallback === 'VOSTFR' ? 'VOSTFR' : 'VF' };
  }
  if (k === 'vf' || k === 'french' || k === 'truefrench') {
    return { lang: 'VF', variantLabel: 'VF' };
  }
  if (k === 'vff') return { lang: 'VF', variantLabel: 'VFF' };
  if (k === 'vfq') return { lang: 'VF', variantLabel: 'VFQ' };
  if (k === 'vostfr' || k === 'subfr') return { lang: 'VOSTFR', variantLabel: 'VOSTFR' };
  if (k === 'vo' || k === 'eng') return { lang: 'VO', variantLabel: 'VO' };
  if (k === 'vosta') return { lang: 'VO', variantLabel: 'VOSTA' };
  if (k === 'multi') return { lang: 'MULTI', variantLabel: 'MULTI' };

  const norm = normalizeLanguage(k);
  const resolvedLang = norm !== 'Inconnue' ? norm : (globalLang && globalLang !== 'Inconnue' ? globalLang : 'Inconnue');
  return { lang: resolvedLang, variantLabel: k ? k.toUpperCase() : (resolvedLang !== 'Inconnue' ? resolvedLang : 'VF') };
}

/**
 * Parses DataLife Engine `/engine/ajax/film_api.php?id=<newsid>` JSON response.
 */
export function parseDleFilmApiJson(
  payload: unknown,
  ctx: {
    globalLang?: LangueType;
    globalQuality?: QualiteType;
    currentAnnee?: number | null;
    currentTmdbId?: string | null;
  } = {}
): {
  lecteurs: ExtractedPlayerCandidate[];
  isNonFilm: boolean;
  metaType: string | null;
  metaTagz: string | null;
  tmdbId: string | null;
  annee: number | null;
} {
  if (!payload || typeof payload !== 'object') {
    return {
      lecteurs: [],
      isNonFilm: false,
      metaType: null,
      metaTagz: null,
      tmdbId: ctx.currentTmdbId ?? null,
      annee: ctx.currentAnnee ?? null,
    };
  }

  const obj = payload as {
    players?: Record<string, unknown>;
    meta?: { tagz?: unknown };
    cast?: { meta?: { tmdb?: unknown; type?: unknown; release?: unknown } };
  };

  const metaTagz = typeof obj.meta?.tagz === 'string' ? obj.meta.tagz.trim() : null;
  const metaType = typeof obj.cast?.meta?.type === 'string' ? obj.cast.meta.type.trim().toLowerCase() : null;
  const isNonFilm =
    Boolean(metaType && metaType !== 'movie') ||
    Boolean(metaTagz && /^s-/i.test(metaTagz));

  let tmdbId = ctx.currentTmdbId ?? null;
  if (!tmdbId && obj.cast?.meta?.tmdb !== undefined && obj.cast?.meta?.tmdb !== null) {
    const rawTmdb = String(obj.cast.meta.tmdb).trim();
    if (/^\d+$/.test(rawTmdb)) tmdbId = rawTmdb;
  }

  let annee = ctx.currentAnnee ?? null;
  if (!annee && typeof obj.cast?.meta?.release === 'string') {
    const ym = obj.cast.meta.release.match(/\b(19[2-9]\d|20[0-3]\d)\b/);
    if (ym) annee = parseInt(ym[1], 10);
  }

  const candidates: ExtractedPlayerCandidate[] = [];
  const players = obj.players;

  if (players && typeof players === 'object' && !Array.isArray(players)) {
    for (const [serverKey, variantsRaw] of Object.entries(players)) {
      const serverLabel = capitalizeKey(serverKey);
      const variantEntries: Array<[string, unknown]> =
        typeof variantsRaw === 'string'
          ? [['default', variantsRaw]]
          : variantsRaw && typeof variantsRaw === 'object' && !Array.isArray(variantsRaw)
            ? Object.entries(variantsRaw as Record<string, unknown>)
            : [];

      for (const [langKey, rawUrlVal] of variantEntries) {
        if (typeof rawUrlVal !== 'string') continue;
        const trimmedUrl = rawUrlVal.trim();
        if (!trimmedUrl) continue;
        const normalizedUrl = trimmedUrl.startsWith('//') ? `https:${trimmedUrl}` : trimmedUrl;
        if (!/^https?:\/\//i.test(normalizedUrl)) continue;
        if (DOWNLOAD_LINK_RE.test(normalizedUrl)) continue;

        let parsed: URL;
        try {
          parsed = validateExternalUrl(normalizedUrl);
        } catch {
          continue;
        }
        const lowerHref = parsed.href.toLowerCase();
        if (IGNORED_IFRAME_HOST_FRAGMENTS.some((frag) => lowerHref.includes(frag))) continue;

        const hostLower = parsed.hostname.toLowerCase().replace(/^www\./, '').replace(/^m\./, '');
        const useServerKeyAsProvider =
          DLE_REDIRECTOR_HOSTS_RE.test(hostLower) || !KNOWN_DIRECT_PLAYER_HOSTS_RE.test(hostLower);
        const fournisseur = useServerKeyAsProvider ? serverLabel : normalizeProvider(parsed.href, serverLabel);

        const { lang, variantLabel } = mapDleLangKey(langKey, ctx.globalLang);
        const urlQuality = normalizeQuality(parsed.href);
        const qualite: QualiteType =
          urlQuality !== 'Inconnue'
            ? urlQuality
            : ctx.globalQuality && ctx.globalQuality !== 'Inconnue'
              ? ctx.globalQuality
              : 'Inconnue';

        candidates.push({
          nom_serveur: `${serverLabel} · ${variantLabel}`,
          fournisseur,
          langue: lang,
          qualite,
          url_iframe: parsed.href,
        });
      }
    }
  }

  return {
    lecteurs: deduplicatePlayers(candidates),
    isNonFilm,
    metaType,
    metaTagz,
    tmdbId,
    annee,
  };
}

function decodeBase64Safe(raw: string): string | null {
  const cleaned = raw.replace(/\s+/g, '').trim();
  if (cleaned.length < 12 || cleaned.length > 8000 || /[^A-Za-z0-9+/=_-]/.test(cleaned)) {
    return null;
  }
  try {
    const normalizedB64 = cleaned.replace(/-/g, '+').replace(/_/g, '/');
    let decoded = Buffer.from(normalizedB64, 'base64').toString('utf8').trim();
    if (/^https?%3A%2F%2F/i.test(decoded) || /^%2F%2F/i.test(decoded)) {
      try {
        decoded = decodeURIComponent(decoded);
      } catch {
        // Keep raw decoded string if malformed percent encoding
      }
    }
    if (
      /^(?:https?:)?\/\/[^\s"'<>]+$/i.test(decoded) ||
      /<iframe\b/i.test(decoded) ||
      (/^[\[{]/.test(decoded) && /https?:\/\//i.test(decoded))
    ) {
      return decoded;
    }
    return null;
  } catch {
    return null;
  }
}

function unescapeJsStringLiterals(code: string): string {
  return code
    .replace(/\\\//g, '/')
    .replace(/\\u002f/gi, '/')
    .replace(/\\u003c|\\x3c/gi, '<')
    .replace(/\\u003e|\\x3e/gi, '>')
    .replace(/\\u0026/gi, '&')
    .replace(/\\"/g, '"')
    .replace(/\\'/g, "'");
}

function extractBalancedBlock(code: string, openIdx: number): string | null {
  const openChar = code[openIdx];
  const closeChar = openChar === '{' ? '}' : openChar === '[' ? ']' : '';
  if (!closeChar) return null;

  let depth = 0;
  let inQuote: string | null = null;
  let escaped = false;
  const maxLen = Math.min(code.length, openIdx + 200_000);

  for (let i = openIdx; i < maxLen; i++) {
    const ch = code[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (inQuote) {
      if (ch === '\\') {
        escaped = true;
      } else if (ch === inQuote) {
        inQuote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      inQuote = ch;
    } else if (ch === openChar) {
      depth++;
    } else if (ch === closeChar) {
      depth--;
      if (depth === 0) {
        return code.slice(openIdx, i + 1);
      }
    }
  }
  return null;
}

function normalizeJsLiteralToJson(raw: string): string {
  let out = '';
  let inSingle = false;
  let inDouble = false;
  let escaped = false;

  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (escaped) {
      out += ch;
      escaped = false;
      continue;
    }
    if (inDouble) {
      if (ch === '\\') {
        escaped = true;
        out += ch;
      } else if (ch === '"') {
        inDouble = false;
        out += ch;
      } else {
        out += ch;
      }
      continue;
    }
    if (inSingle) {
      if (ch === '\\') {
        escaped = true;
        out += ch;
      } else if (ch === "'") {
        inSingle = false;
        out += '"';
      } else if (ch === '"') {
        out += '\\"';
      } else {
        out += ch;
      }
      continue;
    }

    if (ch === '"') {
      inDouble = true;
      out += ch;
    } else if (ch === "'") {
      inSingle = true;
      out += '"';
    } else {
      out += ch;
    }
  }

  return out
    .replace(/,\s*([\]}])/g, '$1')
    .replace(/([{,]\s*)([a-zA-Z_$][a-zA-Z0-9_$]*)\s*:/g, '$1"$2":');
}

function tryParseJsonArrayOrObject(raw: string): unknown[] {
  const results: unknown[] = [];
  const trimmed = raw.trim();
  if (!trimmed) return results;

  const extractFromParsed = (parsed: unknown): unknown[] => {
    if (Array.isArray(parsed)) return parsed;
    if (parsed && typeof parsed === 'object') {
      const collected: unknown[] = [];
      for (const [key, val] of Object.entries(parsed as Record<string, unknown>)) {
        if (key.startsWith('@') || /^(?:context|contexte|schema|type|id|graph)$/i.test(key)) continue;
        if (Array.isArray(val)) {
          for (const entry of val) {
            if (typeof entry === 'string' && !/schema\.org|w3\.org/i.test(entry)) {
              collected.push({ server: key, url: entry });
            } else if (entry && typeof entry === 'object') {
              collected.push({ server: key, ...(entry as Record<string, unknown>) });
            }
          }
        } else if (val && typeof val === 'object') {
          collected.push({ server: key, ...(val as Record<string, unknown>) });
        } else if (typeof val === 'string' && !/schema\.org|w3\.org/i.test(val)) {
          collected.push({ server: key, url: val });
        }
      }
      return collected.length > 0 ? collected : [parsed];
    }
    return [];
  };

  try {
    return extractFromParsed(JSON.parse(trimmed));
  } catch {
    try {
      return extractFromParsed(JSON.parse(normalizeJsLiteralToJson(trimmed)));
    } catch {
      const urlMatches = trimmed.match(/https?:\/\/[^\s"'<>\\]+/g) || [];
      for (const u of urlMatches) {
        results.push({ url: u });
      }
    }
  }
  return results;
}

/**
 * Extracts all episode/chapter links from Madara/WordPress anime overview & episode pages
 * (chapter lists, selectpicker_chapter dropdowns, next/prev buttons, and same-series paths).
 */
export function discoverEpisodeUrlsFromHtml(html: string, pageUrl: string): string[] {
  const $ = cheerio.load(html);
  const discovered = new Set<string>();

  let parsedPage: URL;
  try {
    parsedPage = new URL(pageUrl);
  } catch {
    return [];
  }

  const pageHost = parsedPage.hostname.toLowerCase();
  const cleanSegments = parsedPage.pathname.split('/').filter(Boolean);
  // Series root path: e.g. /anime/red-river (first 2 segments when starting with anime/series/manga/film)
  const seriesRootPath =
    cleanSegments.length >= 2 && /^(?:animes?|series?|mangas?|films?|drama|cartoons?)$/i.test(cleanSegments[0])
      ? `/${cleanSegments[0]}/${cleanSegments[1]}/`
      : null;

  const addCandidateUrl = (rawHref: string | undefined) => {
    const trimmed = (rawHref || '').trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('javascript:')) return;
    try {
      const u = new URL(trimmed, parsedPage.href);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return;
      if (u.hostname.toLowerCase() !== pageHost) return;
      if (EDITORIAL_URL_PATTERNS.some((re) => re.test(u.pathname))) return;
      if (NON_PLAYER_URL_RE.test(u.href)) return;
      u.hash = '';
      // Skip host-switch query params (e.g. ?host=LECTEUR+MOON) when discovering episodes
      if (u.searchParams.has('host') || u.searchParams.has('server') || u.searchParams.has('lecteur')) {
        u.search = '';
      }
      const normPath = u.pathname.replace(/\/+$/, '');
      if (!normPath || normPath === parsedPage.pathname.replace(/\/+$/, '')) return;
      if (seriesRootPath && normPath === seriesRootPath.replace(/\/+$/, '')) return;
      discovered.add(u.href);
    } catch {
      // Ignore malformed href
    }
  };

  // 1. Madara chapter listings & next/prev navigation
  $(
    '.wp-manga-chapter a, .listing-chapters_wrap a, .version-chap a, .chapter-list a, .episodes-list a, .episode-list a, a.next_page, a.prev_page, a[rel="next"], a[rel="prev"]'
  ).each((_, el) => {
    addCandidateUrl($(el).attr('href'));
  });

  // 2. Madara chapter dropdown (select.c-selectpicker.selectpicker_chapter)
  $('select.selectpicker_chapter, select[class*="chapter" i], select[name*="chapter" i], select[class*="episode" i]').each(
    (_, selEl) => {
      $(selEl)
        .find('option')
        .each((__, optEl) => {
          const $opt = $(optEl);
          const redirect = $opt.attr('data-redirect') || $opt.attr('data-url') || $opt.attr('data-href');
          if (redirect) {
            addCandidateUrl(redirect);
            return;
          }
          const val = ($opt.attr('value') || '').trim();
          if (!val) return;
          if (/^https?:\/\//i.test(val) || val.startsWith('/')) {
            addCandidateUrl(val);
          } else if (seriesRootPath && /[a-z]/i.test(val) && val.includes('-')) {
            addCandidateUrl(`${seriesRootPath}${val.replace(/^\/+/, '')}/`);
          }
        });
    }
  );

  // 3. Any same-series deeper links on the page (e.g. /anime/bleach-vf/bleach-001-vf/)
  if (seriesRootPath) {
    const rootLower = seriesRootPath.toLowerCase();
    $('a[href]').each((_, el) => {
      const href = $(el).attr('href');
      if (!href) return;
      try {
        const u = new URL(href, parsedPage.href);
        const pLower = u.pathname.toLowerCase();
        if (u.hostname.toLowerCase() === pageHost && pLower.startsWith(rootLower) && pLower.length > rootLower.length) {
          addCandidateUrl(u.href);
        }
      } catch {
        // ignore
      }
    });
  }

  return Array.from(discovered);
}

export function extractSeriesRootPath(pageUrl: string): string | null {
  try {
    const parsed = new URL(pageUrl);
    const cleanSegments = parsed.pathname.split('/').filter(Boolean);
    if (
      cleanSegments.length >= 2 &&
      /^(?:animes?|series?|mangas?|films?|drama|cartoons?)$/i.test(cleanSegments[0])
    ) {
      return `/${cleanSegments[0]}/${cleanSegments[1]}/`;
    }
    return null;
  } catch {
    return null;
  }
}

export function filterSameSeriesUrls(seedUrl: string, candidateUrls: string[]): string[] {
  let seedParsed: URL;
  try {
    seedParsed = new URL(seedUrl);
  } catch {
    return Array.from(new Set(candidateUrls));
  }

  const seedHost = seedParsed.hostname.toLowerCase();
  const rootPath = extractSeriesRootPath(seedParsed.href);
  const rootPathLower = rootPath ? rootPath.toLowerCase() : null;
  const seedNoSlash = seedParsed.pathname.replace(/\/+$/, '').toLowerCase();
  const rootNoSlash = rootPathLower ? rootPathLower.replace(/\/+$/, '') : null;

  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of candidateUrls) {
    try {
      const u = new URL(raw, seedParsed.href);
      if (u.hostname.toLowerCase() !== seedHost) continue;
      u.hash = '';
      const pathLower = u.pathname.toLowerCase();
      const pathNoSlash = pathLower.replace(/\/+$/, '');
      if (!pathNoSlash || pathNoSlash === seedNoSlash) continue;
      if (rootPathLower && rootNoSlash) {
        if (!pathLower.startsWith(rootPathLower) || pathNoSlash === rootNoSlash) continue;
      }
      if (!seen.has(u.href)) {
        seen.add(u.href);
        out.push(u.href);
      }
    } catch {
      // Ignore malformed URL
    }
  }
  return out;
}

/**
 * Extracts anime/series listing & directory links from a homepage or catalogue page
 * (e.g. /liste-danimes/, /nouveaux-ajouts/, /anime/<slug>/).
 */
export function discoverDirectoryLinksFromHtml(html: string, baseUrl: string): {
  directoryPages: string[];
  mediaPages: string[];
} {
  const $ = cheerio.load(html);
  const directoryPages = new Set<string>();
  const mediaPages = new Set<string>();

  let baseParsed: URL;
  try {
    baseParsed = new URL(baseUrl);
  } catch {
    return { directoryPages: [], mediaPages: [] };
  }
  const baseHost = baseParsed.hostname.toLowerCase();

  const DIRECTORY_ROOT_RE = /\/(?:liste[-_]?d?animes?|nouveaux[-_]?ajouts|catalogue|animes|series|films)(?:\/page\/\d+)?\/?$/i;

  $('a[href]').each((_, el) => {
    const href = ($(el).attr('href') || '').trim();
    if (!href || href.startsWith('#') || href.startsWith('javascript:')) return;
    try {
      const u = new URL(href, baseParsed.href);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return;
      if (u.hostname.toLowerCase() !== baseHost) return;
      u.hash = '';
      if (NON_PLAYER_URL_RE.test(u.href)) return;

      const p = u.pathname.toLowerCase();
      if (DIRECTORY_ROOT_RE.test(p)) {
        directoryPages.add(u.href);
        return;
      }
      if (EDITORIAL_URL_PATTERNS.some((re) => re.test(u.pathname))) return;
      if (/\/(?:animes?|series?|films?|mangas?|episodes?)\/[^/]+/i.test(p)) {
        mediaPages.add(u.href);
      }
    } catch {
      // ignore
    }
  });

  return {
    directoryPages: Array.from(directoryPages),
    mediaPages: Array.from(mediaPages),
  };
}

function extractMadaraMangaId($: cheerio.CheerioAPI, html: string): string | null {
  const holderId =
    $('#manga-chapters-holder').attr('data-id') ||
    $('[data-id].wp-manga-chapters-listing, [data-manga-id]').first().attr('data-id') ||
    $('[data-manga-id]').first().attr('data-manga-id');
  if (holderId && /^\d+$/.test(holderId.trim())) {
    return holderId.trim();
  }

  const bodyCls = $('body').attr('class') || '';
  const postClsMatch = bodyCls.match(/\bpostid-(\d+)\b/);
  if (postClsMatch) return postClsMatch[1];

  const shortlink = $('link[rel="shortlink"]').attr('href') || '';
  const slMatch = shortlink.match(/[?&]p=(\d+)/);
  if (slMatch) return slMatch[1];

  const scriptMatch = html.match(/manga[_-]?id["']?\s*[:=]\s*["']?(\d{2,9})["']?/i);
  if (scriptMatch) return scriptMatch[1];

  return null;
}

export function extractPlayersFromHtml(html: string, pageUrl: string): ExtractedMediaResult {
  const $ = cheerio.load(html);
  const ogTitle = ($('meta[property="og:title"]').attr('content') || '').trim();
  const chapterHeading = ($('#chapter-heading').first().text() || '').trim();

  // DLE / french-stream.net metadata extraction
  const $sTitle = $('#s-title').first();
  let dleTitle = '';
  let dleYear: number | null = null;
  if ($sTitle.length > 0) {
    const releaseText = ($sTitle.find('.release_date').first().text() || '').trim();
    const ym = releaseText.match(/\b(19[2-9]\d|20[0-3]\d)\b/);
    if (ym) dleYear = parseInt(ym[1], 10);
    const $sTitleClone = $sTitle.clone();
    $sTitleClone.find('span.tag.release_date, .release_date').remove();
    dleTitle = $sTitleClone.text().replace(/\s+/g, ' ').trim();
  }

  const dleQualityText = ($('#film_quality').first().text() || $('.short-meta.short-label').first().text() || '').trim();
  const dleLangText = ($('#film_lang').first().text() || $('.short-meta.short-qual').first().text() || '').trim();
  const dleGlobalQuality = normalizeQuality(dleQualityText);
  const dleGlobalLang = normalizeLanguage(dleLangText);

  const dleIsMovieMarker =
    $('.movie-view').length > 0 ||
    $('.movie-players').length > 0 ||
    $('#film_lang').length > 0 ||
    $('#film_quality').length > 0;
  const dleIsSeriesMarker =
    /get_seasons\.php/i.test(html) ||
    $('#seasons').length > 0 ||
    isLikelyNonFilmUrl(pageUrl);
  const dleNewsId = extractDleNewsId(pageUrl, html);

  const h1Title = (
    dleTitle ||
    chapterHeading ||
    $('.post-title h1').first().text() ||
    $('h1').first().text() ||
    ''
  ).trim();
  const docTitle = ($('title').first().text() || '').trim();
  const h1IsUsable = Boolean(h1Title && !/^(?:voiranime|accueil|home)$/i.test(h1Title));
  const cleanedOg = cleanSeoTitle(ogTitle);
  const cleanedDoc = cleanSeoTitle(docTitle);
  const hasEpisodeCue = (t: string) =>
    /(?:episode|chapitre|ep)\s*\d+|\bs\d+\s*e\d+|[-–:]\s*\d{1,4}(?:\s*(?:vostfr|vf|vosta|multi|vo))?\s*$/i.test(t);
  const ogHasSeoPrefix = /^(?:regarder|voir|visionner|streaming|t[eé]l[eé]charger|watch)\b/i.test(ogTitle);

  let rawTitle = '';
  if (dleTitle) {
    rawTitle = dleTitle;
  } else if (h1IsUsable && hasEpisodeCue(h1Title)) {
    rawTitle = h1Title;
  } else if (cleanedOg && hasEpisodeCue(cleanedOg)) {
    rawTitle = cleanedOg;
  } else if (cleanedDoc && hasEpisodeCue(cleanedDoc)) {
    rawTitle = cleanedDoc;
  } else {
    rawTitle =
      (h1IsUsable && (!ogTitle || ogHasSeoPrefix) ? h1Title : ogTitle) ||
      (h1IsUsable ? h1Title : '') ||
      docTitle ||
      '';
  }
  const metaDesc =
    $('meta[name="description"]').attr('content') ||
    $('meta[property="og:description"]').attr('content') ||
    '';
  const bodyContext = `${metaDesc} ${$('[data-tmdb], [data-tmdb-id]').attr('data-tmdb') || ''}`;

  const media = normalizeMediaMetadata(pageUrl, rawTitle, bodyContext);
  if (dleYear && !media.annee) {
    media.annee = dleYear;
  }
  // Keep DLE movie pages classified as 'film' even if #film_lang/description contains 'VOSTFR'
  if (dleIsMovieMarker && !dleIsSeriesMarker) {
    media.media_type = 'film';
  } else if (dleIsSeriesMarker && media.media_type === 'film') {
    media.media_type = 'serie';
  }

  const candidates: ExtractedPlayerCandidate[] = [];
  const resolveEndpoints: string[] = [];
  const hostOptions: HostSelectOption[] = [];
  let totalHostOptionsCount = 0;

  let pageHost = '';
  let pageOrigin = '';
  let pagePathname = '';
  try {
    const parsedPage = new URL(pageUrl);
    pageHost = parsedPage.hostname.toLowerCase();
    pageOrigin = parsedPage.origin;
    pagePathname = parsedPage.pathname.replace(/[-_]/g, ' ');
  } catch {
    pageHost = '';
    pageOrigin = '';
    pagePathname = '';
  }

  const looksLikeDleMovieHostOrDom =
    /french-stream\./i.test(pageHost) ||
    dleIsMovieMarker ||
    $('#player-options').length > 0 ||
    /\bid=["']frate-\d+["']/i.test(html);
  if (dleNewsId && pageOrigin && looksLikeDleMovieHostOrDom && !dleIsSeriesMarker) {
    const filmApiUrl = `${pageOrigin}/engine/ajax/film_api.php?id=${dleNewsId}`;
    if (!resolveEndpoints.includes(filmApiUrl)) {
      resolveEndpoints.push(filmApiUrl);
    }
  }

  const pushCandidate = (
    rawUrl: string | undefined,
    serverHint?: string,
    langHint?: string,
    qualHint?: string
  ) => {
    if (!rawUrl) return;
    const trimmedRaw = rawUrl.trim();
    if (!trimmedRaw) return;

    // Support raw HTML "<iframe ...>" strings stored directly in JS maps or data attributes
    if (/<iframe\b/i.test(trimmedRaw)) {
      const $b = cheerio.load(trimmedRaw);
      $b('iframe').each((_, f) => {
        pushCandidate(
          $b(f).attr('src') || $b(f).attr('data-src') || $b(f).attr('data-lazy-src'),
          serverHint,
          langHint,
          qualHint
        );
      });
      return;
    }

    const decodedB64 = decodeBase64Safe(trimmedRaw);
    if (decodedB64) {
      if (/<iframe\b/i.test(decodedB64)) {
        const $b = cheerio.load(decodedB64);
        $b('iframe').each((_, f) => {
          pushCandidate($b(f).attr('src') || $b(f).attr('data-src'), serverHint, langHint, qualHint);
        });
        return;
      }
      if (/^[\[{]/.test(decodedB64.trim())) {
        for (const item of tryParseJsonArrayOrObject(decodedB64)) {
          if (typeof item === 'string') pushCandidate(item, serverHint, langHint, qualHint);
          else if (item && typeof item === 'object') {
            const obj = item as Record<string, unknown>;
            pushCandidate(
              (obj.url || obj.src || obj.iframe || obj.embed || obj.link) as string | undefined,
              (obj.server || obj.host || obj.name || obj.label || serverHint) as string | undefined,
              (obj.lang || obj.langue || langHint) as string | undefined,
              (obj.quality || obj.qualite || qualHint) as string | undefined
            );
          }
        }
        return;
      }
      rawUrl = decodedB64.trim();
    }

    const resolved = resolveSafeUrl(rawUrl, pageUrl);
    if (!resolved) return;
    if (NON_PLAYER_URL_RE.test(resolved) || DOWNLOAD_LINK_RE.test(resolved)) return;
    if (serverHint && DOWNLOAD_TEXT_RE.test(serverHint)) return;
    if (/schema\.org|w3\.org/i.test(resolved)) return;
    if (serverHint && /^@/i.test(serverHint.trim())) {
      serverHint = undefined;
    }

    // Skip links pointing back to regular navigation or host-switcher pages on the same source host unless explicitly an embed/player route
    try {
      const targetParsed = new URL(resolved);
      const targetHost = targetParsed.hostname.toLowerCase();
      if (targetHost === pageHost) {
        const isQuerySwitcher = /[?&](?:host|server|lecteur|player)=/i.test(targetParsed.search);
        const isEmbedPath = /embed|player|lecteur|resolve|ajax/i.test(targetParsed.pathname);
        if (isQuerySwitcher || !isEmbedPath) {
          return;
        }
      }
    } catch {
      return;
    }

    // If it looks like a resolve API endpoint (e.g., wp-json/.../resolve), queue it
    if (/\/wp-json\/.*resolve|\/api\/.*player|ajax.*player|\/engine\/ajax\/film_api\.php/i.test(resolved)) {
      if (!resolveEndpoints.includes(resolved)) {
        resolveEndpoints.push(resolved);
      }
      return;
    }

    const fournisseur = normalizeProvider(resolved, serverHint);
    const hintLang = normalizeLanguage(`${langHint || ''} ${serverHint || ''}`);
    const langue =
      hintLang !== 'Inconnue'
        ? hintLang
        : dleGlobalLang !== 'Inconnue'
          ? dleGlobalLang
          : normalizeLanguage(`${rawTitle} ${pagePathname}`);
    const rawQuality = normalizeQuality(`${qualHint || ''} ${serverHint || ''} ${resolved}`);
    const qualite = rawQuality !== 'Inconnue' ? rawQuality : dleGlobalQuality;
    const nom_serveur = normalizeServerName(serverHint, fournisseur, candidates.length);

    candidates.push({
      nom_serveur,
      fournisseur,
      langue,
      qualite,
      url_iframe: resolved,
    });
  };

  // 1. Direct iframe elements (skipping trailer / promo containers)
  $('iframe').each((_, el) => {
    const $el = $(el);
    const src =
      $el.attr('src') ||
      $el.attr('data-src') ||
      $el.attr('data-lazy-src') ||
      $el.attr('data-litespeed-src') ||
      $el.attr('data-original') ||
      $el.attr('data-url');
    const trailerAttr = `${$el.attr('id') || ''} ${$el.attr('class') || ''} ${$el.attr('title') || ''} ${
      $el.closest('[id*="trailer" i], [class*="trailer" i], [class*="bande-annonce" i]').attr('class') || ''
    }`;
    if (TRAILER_CONTEXT_RE.test(trailerAttr) && !$el.closest('.reading-content, .player-wrap, .video-container').length) {
      return;
    }
    const parentText = $el.closest('[data-lang], [data-server], .player-wrap, .video-container').text();
    const langAttr = $el.attr('data-lang') || $el.closest('[data-lang]').attr('data-lang');
    const qualAttr = $el.attr('data-quality') || $el.closest('[data-quality]').attr('data-quality');
    const serverAttr = $el.attr('title') || $el.attr('data-server') || $el.attr('name');
    pushCandidate(src, serverAttr, langAttr || parentText.slice(0, 120), qualAttr);
  });

  // 2. <noscript>, <template>, and <textarea> iframe fallbacks
  $('noscript, template, textarea').each((_, el) => {
    const inner = $(el).html() || $(el).text() || '';
    if (inner.includes('<iframe') || inner.includes('data-src')) {
      const $inner = cheerio.load(inner);
      $inner('iframe').each((__, iframeEl) => {
        const src = $inner(iframeEl).attr('src') || $inner(iframeEl).attr('data-src');
        pushCandidate(src, $inner(iframeEl).attr('title'));
      });
    }
  });

  // 2b. Direct HTML5 <video> / <source> streams (when page serves direct mp4/m3u8 without iframe)
  $('video').each((_, el) => {
    const $v = $(el);
    const trailerAttr = `${$v.attr('id') || ''} ${$v.attr('class') || ''} ${
      $v.closest('[id*="trailer" i], [class*="trailer" i], [class*="bande-annonce" i]').attr('class') || ''
    }`;
    if (TRAILER_CONTEXT_RE.test(trailerAttr) && !$v.closest('.reading-content, .player-wrap, .video-container').length) {
      return;
    }
    const directSrc = $v.attr('src') || $v.attr('data-src');
    if (directSrc) {
      pushCandidate(directSrc, $v.attr('title') || $v.attr('data-server'), $v.attr('data-lang'), $v.attr('data-quality'));
    }
    $v.find('source').each((__, srcEl) => {
      const $s = $(srcEl);
      pushCandidate(
        $s.attr('src') || $s.attr('data-src'),
        $s.attr('label') || $v.attr('title'),
        $v.attr('data-lang'),
        $s.attr('res') || $s.attr('size') || $s.attr('data-quality')
      );
    });
  });

  // 3. Player selector buttons / tabs / data attributes (including JSON data-hosts / data-sources)
  const seenHostSelectKeys = new Set<string>();
  const dooPlayTargets: Array<{ post: string; nume: string; type: string; label: string }> = [];
  const seenDooPlayKeys = new Set<string>();

  $('[data-post][data-nume]').each((_, el) => {
    const $el = $(el);
    const post = ($el.attr('data-post') || '').trim();
    const nume = ($el.attr('data-nume') || '').trim();
    const type = ($el.attr('data-type') || 'tv').trim();
    if (!post || !nume || nume.toLowerCase() === 'trailer') return;
    const key = `${post}:${nume}:${type}`;
    if (seenDooPlayKeys.has(key)) return;
    seenDooPlayKeys.add(key);
    dooPlayTargets.push({
      post,
      nume,
      type,
      label: $el.text().replace(/\s+/g, ' ').trim() || `Lecteur ${nume}`,
    });
  });

  $(
    '[data-src]:not(iframe):not(img):not(script):not(video):not(source), [data-url], [data-embed], [data-iframe], [data-link], [data-player-url], [data-player], [data-server-url], [data-redirect], [data-href], [data-hosts], [data-sources], [data-video], [data-content], .player-option, .player-tab, .btn-player, .server-item, .host-option'
  ).each((_, el) => {
    const $el = $(el);
    const rawJsonAttr = $el.attr('data-hosts') || $el.attr('data-sources');
    if (rawJsonAttr) {
      for (const item of tryParseJsonArrayOrObject(rawJsonAttr)) {
        if (typeof item === 'string') pushCandidate(item);
        else if (item && typeof item === 'object') {
          const obj = item as Record<string, unknown>;
          pushCandidate(
            (obj.url || obj.src || obj.iframe || obj.embed || obj.link) as string | undefined,
            (obj.server || obj.host || obj.name || obj.label) as string | undefined,
            (obj.lang || obj.langue) as string | undefined,
            (obj.quality || obj.qualite) as string | undefined
          );
        }
      }
    }

    const contentAttr = $el.attr('data-content') || '';
    if (contentAttr.includes('<iframe')) {
      const label = $el.attr('data-server') || $el.text().replace(/\s+/g, ' ').trim();
      pushCandidate(contentAttr, label, label, label);
    }

    const label = $el.attr('data-server') || $el.text().replace(/\s+/g, ' ').trim();
    if (DOWNLOAD_TEXT_RE.test(label) || DOWNLOAD_LINK_RE.test($el.attr('href') || '')) {
      return;
    }
    const redirectAttr = $el.attr('data-redirect') || $el.attr('data-href');
    if (redirectAttr && /[?&](?:host|server|lecteur|player)=/i.test(redirectAttr) && !$el.is('option[selected]')) {
      const resolvedSwitch = resolveSafeUrl(redirectAttr, pageUrl);
      if (resolvedSwitch && !seenHostSelectKeys.has(resolvedSwitch)) {
        seenHostSelectKeys.add(resolvedSwitch);
        hostOptions.push({ paramName: '__url__', value: resolvedSwitch, label: label || 'Lecteur' });
      }
    }

    const url =
      $el.attr('data-iframe') ||
      $el.attr('data-embed') ||
      $el.attr('data-player-url') ||
      $el.attr('data-server-url') ||
      $el.attr('data-player') ||
      $el.attr('data-video') ||
      $el.attr('data-url') ||
      $el.attr('data-src') ||
      $el.attr('data-link');
    const lang = $el.attr('data-lang') || $el.attr('data-language') || label;
    const qual = $el.attr('data-quality') || label;
    pushCandidate(url, label, lang, qual);
  });

  // 3b. Same-host switcher anchor links (?host=..., ?server=..., ?lecteur=...)
  $('a[href*="host="], a[href*="server="], a[href*="lecteur="]').each((_, el) => {
    const $a = $(el);
    const href = ($a.attr('href') || '').trim();
    const resolvedSwitch = resolveSafeUrl(href, pageUrl);
    if (!resolvedSwitch) return;
    try {
      if (new URL(resolvedSwitch).hostname.toLowerCase() === pageHost && !seenHostSelectKeys.has(resolvedSwitch)) {
        seenHostSelectKeys.add(resolvedSwitch);
        const label = $a.text().replace(/\s+/g, ' ').trim() || 'Lecteur';
        hostOptions.push({ paramName: '__url__', value: resolvedSwitch, label });
      }
    } catch {
      // ignore
    }
  });

  // 4. Multi-host <select> / <option> selectors (e.g., Madara select.selectpicker.host-select)
  $('select').each((_, selEl) => {
    const $sel = $(selEl);
    const cls = ($sel.attr('class') || '').toLowerCase();
    const idAttr = ($sel.attr('id') || '').toLowerCase();
    const nameAttr = ($sel.attr('name') || '').toLowerCase();
    const isChapterSelect =
      cls.includes('chapter') || cls.includes('episode') || nameAttr.includes('chapter') || idAttr.includes('chapter');
    if (isChapterSelect) return;

    const $opts = $sel.find('option');
    if ($opts.length === 0) return;

    const optionTexts = $opts
      .map((__, o) => $(o).text().trim())
      .get()
      .join(' ');
    const isHostSelector =
      /host|server|player|lecteur|mirror|source|vidmoly|sibnet|sendvid|voe|moon|stape|streamtape|uqload|filemoon|luluvdo|mixdrop|mytv|dood|netu|streamwish|vidhide|mp4upload/i.test(
        `${cls} ${idAttr} ${nameAttr} ${optionTexts}`
      );
    if (!isHostSelector) return;

    // Madara often renders the host-select twice (top & bottom). Deduplicate options across clones.
    const validOpts = $opts.filter((__, o) => {
      const t = $(o).text().trim().toLowerCase();
      return Boolean(t) && !/^(?:--|choisir|select|server)/i.test(t);
    });
    if (validOpts.length > totalHostOptionsCount) {
      totalHostOptionsCount = validOpts.length;
    }

    const paramName = ($sel.attr('name') || 'host').trim() || 'host';

    validOpts.each((__, optEl) => {
      const $opt = $(optEl);
      const label = $opt.text().replace(/\s+/g, ' ').trim();
      const val = ($opt.attr('value') || label).trim();
      const attribs = optEl.attribs || {};

      // Inspect every attribute on <option> for direct embed URLs, base64, embedded iframes, or same-host switcher URLs (including relative ?host=...)
      for (const [attrKey, attrVal] of Object.entries(attribs)) {
        if (!attrVal) continue;
        const looksRelativeSwitch =
          /^(?:\?|\.\.?\/|\/)[^\s"'<>]+$/.test(attrVal) &&
          (/(?:host|server|lecteur|player|t)=/i.test(attrVal) || attrKey === 'data-redirect' || attrKey === 'data-url');
        if (
          looksRelativeSwitch ||
          /^https?:\/\//i.test(attrVal) ||
          attrVal.startsWith('//') ||
          /^aHR0c|^PGlmcmFtZQ/i.test(attrVal)
        ) {
          const resolvedOpt = resolveSafeUrl(attrVal, pageUrl);
          let isSameHostPage = false;
          if (resolvedOpt && pageHost) {
            try {
              const ohParsed = new URL(resolvedOpt);
              const oh = ohParsed.hostname.toLowerCase();
              if (
                oh === pageHost &&
                (/[?&](?:host|server|lecteur|player|t)=/i.test(ohParsed.search) ||
                  !/embed|player|resolve|ajax/i.test(ohParsed.pathname))
              ) {
                isSameHostPage = true;
              }
            } catch {
              isSameHostPage = false;
            }
          }
          if (isSameHostPage && resolvedOpt) {
            if (!$opt.is('[selected]') && !seenHostSelectKeys.has(resolvedOpt)) {
              seenHostSelectKeys.add(resolvedOpt);
              hostOptions.push({ paramName: '__url__', value: resolvedOpt, label: label || attrKey });
            }
          } else {
            pushCandidate(attrVal, label || attrKey, label, label);
          }
        } else if (attrVal.includes('<iframe')) {
          pushCandidate(attrVal, label, label, label);
        }
      }

      const key = `${paramName}:${val}`;
      if (val && !seenHostSelectKeys.has(key) && !/^https?:\/\//i.test(val) && !$opt.is('[selected]')) {
        seenHostSelectKeys.add(key);
        hostOptions.push({ paramName, value: val, label: label || val });
      }
    });
  });

  // 5. Deep <script> extraction: JSON objects, balanced JS literals, unescaped slashes, base64 atob(), inline iframes & embed URLs
  $('script').each((_, el) => {
    const rawCode = $(el).html() || '';
    if (!rawCode) return;

    const scriptType = ($(el).attr('type') || '').toLowerCase();
    if (scriptType === 'application/ld+json') {
      // Only extract VideoObject embedUrl/contentUrl from JSON-LD; never treat @context/WebPage/Organization as players
      try {
        const parsedLd = JSON.parse(rawCode);
        const visitLd = (node: unknown) => {
          if (!node) return;
          if (Array.isArray(node)) {
            node.forEach(visitLd);
            return;
          }
          if (typeof node === 'object') {
            const obj = node as Record<string, unknown>;
            const t = String(obj['@type'] || '').toLowerCase();
            if (t.includes('videoobject')) {
              if (typeof obj.embedUrl === 'string') pushCandidate(obj.embedUrl);
              if (typeof obj.contentUrl === 'string') pushCandidate(obj.contentUrl);
            }
            if (Array.isArray(obj['@graph'])) visitLd(obj['@graph']);
          }
        };
        visitLd(parsedLd);
      } catch {
        // Ignore malformed JSON-LD
      }
      return;
    }
    if (scriptType === 'application/json') {
      if (/"@context"\s*:/i.test(rawCode) && /schema\.org/i.test(rawCode)) {
        return;
      }
      for (const item of tryParseJsonArrayOrObject(rawCode)) {
        if (item && typeof item === 'object') {
          const obj = item as Record<string, unknown>;
          const srv = (obj.server || obj.host || obj.name || obj.label) as string | undefined;
          if (srv && srv.startsWith('@')) continue;
          pushCandidate(
            (obj.url || obj.src || obj.iframe || obj.embed || obj.link) as string | undefined,
            srv,
            (obj.lang || obj.language || obj.langue) as string | undefined,
            (obj.quality || obj.qualite) as string | undefined
          );
        }
      }
      return;
    }

    const code = unescapeJsStringLiterals(rawCode);

    // Detect wp-json or ajax resolve endpoints inside scripts
    const resolveMatches =
      code.match(/(?:https?:\/\/[^\s"'`]*)?\/(?:wp-json\/[^\s"'`]*resolve|api\/[^\s"'`]*player)[^\s"'`]*/gi) ||
      [];
    for (const ep of resolveMatches) {
      const fullEp = resolveSafeUrl(ep, pageUrl);
      if (fullEp && !resolveEndpoints.includes(fullEp)) {
        resolveEndpoints.push(fullEp);
      }
    }

    // 5a. Decode atob("...") base64 payloads inside scripts (allowing whitespace/newlines)
    const atobRe = /atob\s*\(\s*["']([A-Za-z0-9+/=_\s-]{12,})["']\s*\)/g;
    let bMatch: RegExpExecArray | null;
    while ((bMatch = atobRe.exec(code)) !== null) {
      pushCandidate(bMatch[1]);
    }

    // 5b. Inline <iframe ... src/data-src="..."> HTML strings inside scripts
    const inlineIframeRe = /<iframe[^>]+(?:src|data-src)=["']([^"']+)["'][^>]*>/gi;
    let ifMatch: RegExpExecArray | null;
    while ((ifMatch = inlineIframeRe.exec(code)) !== null) {
      const startCtx = Math.max(0, ifMatch.index - 100);
      const nearby = code.slice(startCtx, ifMatch.index + ifMatch[0].length);
      const hintMatch = nearby.match(/(?:LECTEUR|PLAYER|SERVER)\s+[A-Z0-9_-]+/i);
      pushCandidate(ifMatch[1], hintMatch?.[0]);
    }

    // 5c. Balanced JS object/array assignments holding player objects or host maps
    const varAssignRe =
      /(?:thisChapterSources|playerSources|videoSources|streamSources|episodeSources|serverList|playerList|iframeList|videoLinks|lecteurs|embeds|sources|hosts|servers|players|chapterHosts|hostMap|hostsMap|chapter_sources|all_hosts|video_hosts|mirrors)\s*=\s*([\[{])/gi;
    let m: RegExpExecArray | null;
    while ((m = varAssignRe.exec(code)) !== null) {
      const openIdx = m.index + m[0].length - 1;
      const balanced = extractBalancedBlock(code, openIdx);
      if (!balanced) continue;
      const items = tryParseJsonArrayOrObject(balanced);
      for (const item of items) {
        if (typeof item === 'string') {
          pushCandidate(item);
        } else if (item && typeof item === 'object') {
          const obj = item as Record<string, unknown>;
          const urlVal =
            (obj.url as string) ||
            (obj.src as string) ||
            (obj.iframe as string) ||
            (obj.embed as string) ||
            (obj.link as string) ||
            (obj.html as string);
          const srv = (obj.server as string) || (obj.host as string) || (obj.name as string) || (obj.label as string);
          const lng = (obj.lang as string) || (obj.language as string) || (obj.langue as string);
          const ql = (obj.quality as string) || (obj.qualite as string);
          pushCandidate(urlVal, srv, lng, ql);
        }
      }
    }

    // 5d. Key-value host pairs ("LECTEUR MOON": "https://..." or "<iframe...>" or base64)
    const hostPairRe =
      /["']((?:LECTEUR|PLAYER|SERVER|HOST)[^"']{0,32})["']\s*[:=]\s*["']((?:https?:\/\/|\/\/|<iframe|aHR0c|PGlmcmFtZQ)[^"']+)["']/gi;
    let hpMatch: RegExpExecArray | null;
    while ((hpMatch = hostPairRe.exec(code)) !== null) {
      pushCandidate(hpMatch[2], hpMatch[1], hpMatch[1], hpMatch[1]);
    }

    // 5e. External embed URLs inside player-related scripts
    if (/host-select|LECTEUR|embed|iframe|player|switchHost|changeHost|chapter|reading-content/i.test(code)) {
      const urlMatches = code.match(/https?:\/\/[^\s"'<>\\`]+/g) || [];
      for (const u of urlMatches) {
        try {
          const parsedU = new URL(u);
          const h = parsedU.hostname.toLowerCase();
          if (h === pageHost) continue;
          if (IGNORED_SCRIPT_URL_HOSTS_RE.test(h)) continue;
          if (NON_PLAYER_URL_RE.test(u)) continue;
          if (EMBED_LIKE_URL_RE.test(u) || /LECTEUR|switchHost|host-select|reading-content/i.test(code)) {
            // In broad player scripts, keep strict embed-like paths unless near a LECTEUR keyword
            if (EMBED_LIKE_URL_RE.test(u)) {
              pushCandidate(u);
            } else {
              const idx = code.indexOf(u);
              const ctx = code.slice(Math.max(0, idx - 80), idx + u.length + 40);
              if (/lecteur|player|iframe|embed|host|server|mirror/i.test(ctx)) {
                pushCandidate(u);
              }
            }
          }
        } catch {
          // ignore malformed URL
        }
      }
    }
  });

  const discoveredEpisodeUrls = discoverEpisodeUrlsFromHtml(html, pageUrl);
  const madaraMangaId = extractMadaraMangaId($, html);

  return {
    ...media,
    url_source: pageUrl,
    lecteurs: deduplicatePlayers(candidates),
    resolveEndpoints,
    hostOptions,
    totalHostOptionsCount: totalHostOptionsCount > 0 ? totalHostOptionsCount : undefined,
    discoveredEpisodeUrls,
    madaraMangaId,
    dooPlayTargets: dooPlayTargets.length > 0 ? dooPlayTargets : undefined,
    dleNewsId,
    dleGlobalLang,
    dleGlobalQuality,
    dleIsMovieMarker,
    dleIsSeriesMarker,
  };
}

export function probeEmbedAvailability(
  status: number,
  bodyText: string
): 'ok' | 'warning' | 'deferred' {
  if (status === 404 || status === 410 || DEAD_PAGE_PATTERNS.some((re) => re.test(bodyText))) {
    return 'warning';
  }
  if (status === 403 || status === 429 || status >= 500 || status === 0) {
    return 'deferred';
  }
  return 'ok';
}

export function parseHlsResolution(m3u8Text: string): QualiteType {
  let maxHeight = 0;
  const resRegex = /RESOLUTION=\d+x(\d+)/gi;
  let m: RegExpExecArray | null;
  while ((m = resRegex.exec(m3u8Text)) !== null) {
    const h = parseInt(m[1], 10);
    if (h > maxHeight) maxHeight = h;
  }
  if (maxHeight >= 2160) return '4K';
  if (maxHeight >= 1080) return '1080p';
  if (maxHeight >= 720) return '720p';
  if (maxHeight >= 480) return '480p';
  if (maxHeight >= 360) return '360p';
  return 'Inconnue';
}

export function detectQualityFromHtml(html: string): {
  quality: QualiteType;
  m3u8Urls: string[];
} {
  const m3u8Urls: string[] = [];
  const m3u8Matches = html.match(/https?:\/\/[^\s"'<>\\]+\.m3u8[^\s"'<>\\]*/gi) || [];
  for (const url of m3u8Matches) {
    if (!m3u8Urls.includes(url)) m3u8Urls.push(url);
  }
  const quality = normalizeQuality(html);
  return { quality, m3u8Urls };
}
