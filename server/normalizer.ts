import type {
  ExtractedPlayerCandidate,
  LangueType,
  MediaType,
  QualiteType,
} from './types.ts';

const QUALITY_RANK: Record<QualiteType, number> = {
  '4K': 7,
  '1080p': 6,
  '720p': 5,
  'HD': 4,
  '480p': 3,
  'SD': 2,
  '360p': 1,
  'Inconnue': 0,
};

const LANG_RANK: Record<LangueType, number> = {
  'VF': 5,
  'MULTI': 4,
  'VOSTFR': 3,
  'VO': 2,
  'Inconnue': 1,
};

const PRIVATE_HOST_PATTERNS = [
  /^localhost$/i,
  /^127\./,
  /^0\.0\.0\.0$/,
  /^::1$/,
  /^10\./,
  /^192\.168\./,
  /^169\.254\./,
  /^172\.(1[6-9]|2\d|3[0-1])\./,
  /^fc00:/i,
  /^fe80:/i,
  /\.local$/i,
  /\.internal$/i,
];

export function isDemoUrl(rawUrl: string): boolean {
  return rawUrl.trim().startsWith('demo://');
}

/**
 * Validates external HTTP/HTTPS URLs and blocks loopback, private, and link-local hosts (SSRF guard).
 */
export function validateExternalUrl(rawUrl: string): URL {
  const trimmed = rawUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`URL invalide : ${trimmed}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Protocole non autorisé : ${parsed.protocol}`);
  }
  const hostname = parsed.hostname.replace(/^\[|\]$/g, '');
  if (!hostname) {
    throw new Error('Nom d’hôte manquant dans l’URL');
  }
  for (const pattern of PRIVATE_HOST_PATTERNS) {
    if (pattern.test(hostname)) {
      throw new Error(`Hôte privé ou local bloqué : ${hostname}`);
    }
  }
  return parsed;
}

export function slugify(input: string): string {
  return input
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 120);
}

export function pad2(n: number): string {
  return String(Math.max(0, Math.floor(n))).padStart(2, '0');
}

export function normalizeLanguage(hint: string | null | undefined): LangueType {
  const s = (hint || '').toLowerCase();
  if (!s) return 'Inconnue';
  if (/\bmulti\b|vf\/vostfr|vf\s*\+\s*vostfr/.test(s)) return 'MULTI';
  if (/\bvostfr\b|vost-fr|sub-?fr|french\s*sub|\bvo\s*stfr\b/.test(s)) return 'VOSTFR';
  if (/\bvf\b|\bfrench\b|\bfr\b|vff|vfq|truefrench/.test(s)) return 'VF';
  if (/\bvo\b|\bvosta\b|\beng\b|\benglish\b|\boriginal\b/.test(s)) return 'VO';
  return 'Inconnue';
}

export function normalizeQuality(hint: string | null | undefined): QualiteType {
  const s = (hint || '').toLowerCase();
  if (!s) return 'Inconnue';
  if (/\b(4k|2160p|uhd)\b/.test(s)) return '4K';
  if (/\b(1080p|fhd|full\s*hd)\b/.test(s)) return '1080p';
  if (/\b(720p)\b/.test(s)) return '720p';
  if (/\b(480p)\b/.test(s)) return '480p';
  if (/\b(360p)\b/.test(s)) return '360p';
  if (/\b(hd|hdrip|web-?dl|bluray|bdrip)\b/.test(s)) return 'HD';
  if (/\b(sd|cam|ts|dvdrip)\b/.test(s)) return 'SD';
  return 'Inconnue';
}

export function getQualityRank(q: QualiteType): number {
  return QUALITY_RANK[q] ?? 0;
}

/**
 * Extracts a clean generic provider name from any embed URL or label hint.
 * Intentionally provider-agnostic (works across any iframe host).
 */
export function normalizeProvider(urlIframe: string, labelHint?: string): string {
  try {
    const u = new URL(urlIframe);
    const host = u.hostname.toLowerCase().replace(/^www\./, '').replace(/^m\./, '');
    const parts = host.split('.').filter(Boolean);
    let root = parts.length >= 2 ? parts[parts.length - 2] : parts[0] || host;
    // Handle multi-part TLDs like co.uk
    if (parts.length >= 3 && ['co', 'com', 'org', 'net'].includes(parts[parts.length - 2])) {
      root = parts[parts.length - 3];
    }
    if (root && root.length >= 2) {
      return root.charAt(0).toUpperCase() + root.slice(1);
    }
    return host;
  } catch {
    if (labelHint && labelHint.trim()) {
      return labelHint.trim().slice(0, 40);
    }
    return 'Externe';
  }
}

export function normalizeServerName(
  rawName: string | null | undefined,
  provider: string,
  index: number
): string {
  const cleaned = (rawName || '').replace(/\s+/g, ' ').trim();
  if (cleaned && cleaned.length >= 2 && cleaned.length <= 45) {
    return cleaned;
  }
  return `Lecteur ${index + 1} · ${provider}`;
}

export function deduplicateRepeatedTitleSegments(raw: string): string {
  const s = (raw || '').replace(/\s+/g, ' ').trim();
  if (!s) return '';

  const parts = s
    .split(/\s+[-–—|]\s+|\s+:\s+/)
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length <= 1) return s;

  const normalizeKey = (t: string) =>
    t
      .toLowerCase()
      .replace(/[’`]/g, "'")
      .replace(/\s*\(?\s*(?:vostfr|vf|vosta|multi|vo)\s*\)?\s*$/i, '')
      .replace(/\s+/g, ' ')
      .trim();

  const collapsed: string[] = [];
  for (const part of parts) {
    const prev = collapsed[collapsed.length - 1];
    if (!prev) {
      collapsed.push(part);
      continue;
    }

    const prevKey = normalizeKey(prev);
    const curKey = normalizeKey(part);
    if (prevKey && prevKey === curKey) {
      // Keep the richer form if one includes a language tag like (VF) / VOSTFR
      if (part.length > prev.length) {
        collapsed[collapsed.length - 1] = part;
      }
      continue;
    }

    // Handle "Series Name - Series Name 11 VOSTFR" / "Series Name - Series Name Episode 11"
    if (prevKey.length >= 3 && part.toLowerCase().startsWith(prev.toLowerCase())) {
      const tail = part.slice(prev.length).trim();
      if (/^(?:s(?:aison|eason)?\s*\d|e(?:p(?:isode)?)?\s*\d|chapitre\s*\d|\d{1,4}\b|\(?(?:vostfr|vf|vosta|multi|vo)\)?\b)/i.test(tail)) {
        if (/^\(?(?:vostfr|vf|vosta|multi|vo)\)?$/i.test(tail)) {
          collapsed[collapsed.length - 1] = `${prev} ${tail}`.trim();
        } else {
          collapsed.push(tail);
        }
        continue;
      }
    }

    collapsed.push(part);
  }

  return collapsed.join(' - ').trim();
}

export function normalizeTypography(raw: string): string {
  return (raw || '')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/[\u00A0\u2007\u202F]/g, ' ')
    .replace(/[’‘‛′`]/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

export function cleanSeoTitle(raw: string): string {
  let s = normalizeTypography(raw);
  if (!s) return '';

  // 1. Strip leading SEO phrases (strict word boundaries + whitespace so titles like "Re:Zero" or "Regard" are never touched)
  const leadingRe =
    /^(?:(?:regarder|visionner)\s+(?:gratuitement\s+|en\s+ligne\s+|en\s+streaming\s+|l['’]anim[eé]\s+|la\s+s[eé]rie\s+|le\s+film\s+|les\s+[eé]pisodes?\s+de\s+)*|voir\s+(?:gratuitement\s+|en\s+ligne\s+|en\s+streaming\s+|l['’]anim[eé]\s+|la\s+s[eé]rie\s+|le\s+film\s+|les\s+[eé]pisodes?\s+de\s+)+|(?:en\s+)?streaming\s+(?:gratuit(?:ement)?\s+)?|t[eé]l[eé]charger\s+(?:gratuitement\s+)?|(?:watch|stream)\s+(?:free\s+|online\s+)+|(?:voiranime(?:\.[a-z]{2,6})?|anime-?sama|vostfree|neko-?sama)\s*[:\-–—|]+\s*)/i;

  for (let i = 0; i < 4; i++) {
    const next = s
      .replace(leadingRe, '')
      .replace(/^(?:l['’]anim[eé]|les\s+[eé]pisodes?\s+de|la\s+s[eé]rie)\s+/i, '')
      .replace(/^[:\-–—|]+\s*/, '')
      .trim();
    if (!next || next === s) break;
    s = next;
  }

  // 2. Strip trailing SEO / site / quality / streaming phrases iteratively
  const trailingPatterns = [
    /\s*\|\s*[^|]+$/,
    /\s*(?:[-–—|]+\s*|\bsur\s+)(?:voiranime(?:\.[a-z]{2,6})?|voir(?:\.{2,3})?|anime-?sama|vostfree|neko-?sama|otakufr|french-?stream(?:\.[a-z]{2,6})?|ianime)(?:\b.*|\.{2,3}|$)/i,
    /\s*(?:[-–—|]+\s*)?(?:\b(?:film|s[eé]rie)\s+)?(?:\ben\s+)?stream(?:ing)?(?:\s+(?:complet|integral|int[eé]gral|vf|vff|vfq|truefrench|french|vostfr|vosta|multi|vo|gratuit(?:ement)?|full\s*hd|hd|en\s+ligne))*\s*$/i,
    /\s*(?:[-–—|]+\s*)?(?:\ben\s+ligne|gratuitement|gratuit)\s*$/i,
    /\s*(?:[-–—|]+\s*)?(?:\ben\s+)?(?:full\s*hd|ultra\s*hd|1080p|720p|4k|uhd)\s*$/i,
    /\s*(?:[-–—|]+\s*)?\ben\s+hd\s*$/i,
    /\s*[-–—|]+\s*hd\s*$/i,
    /\s*\(\s*(?:full\s*hd|ultra\s*hd|hd|1080p|720p|4k)\s*\)\s*$/i,
    /\s*[-–—|:]+\s*$/,
  ];

  for (let pass = 0; pass < 6; pass++) {
    const before = s;
    for (const re of trailingPatterns) {
      const candidate = s.replace(re, '').trim();
      if (candidate) {
        s = candidate;
      }
    }
    if (s === before) break;
  }

  return deduplicateRepeatedTitleSegments(normalizeTypography(s));
}

export function normalizeMediaMetadata(
  urlSource: string,
  rawTitle: string,
  contextText = ''
): {
  media_type: MediaType;
  titre: string;
  titre_serie: string;
  saison: number;
  episode: number;
  code_episode: string;
  annee: number | null;
  slug: string;
  cle_tri: string;
  tmdb_id: string | null;
} {
  let urlPathname = urlSource;
  try {
    urlPathname = new URL(urlSource).pathname;
  } catch {
    urlPathname = urlSource;
  }

  const pathSegments = urlPathname.split('/').filter(Boolean);
  const lastPathSeg = pathSegments[pathSegments.length - 1] || '';
  const parentPathSeg = pathSegments.length >= 2 ? pathSegments[pathSegments.length - 2] : '';
  const isSeriesOverviewUrl =
    pathSegments.length === 2 &&
    /^(?:animes?|series?|mangas?|films?|drama|cartoons?)$/i.test(pathSegments[0]);

  const seoCleanedTitle = cleanSeoTitle(rawTitle);
  const workingTitle = seoCleanedTitle || rawTitle;
  const combined = `${urlPathname} ${rawTitle} ${contextText}`.toLowerCase();

  // Detect episode & season from URL or title
  let saison = 0;
  let episode = 0;

  const titleAndSegForMatch = `${workingTitle} ${lastPathSeg}`;
  const sxeMatch =
    titleAndSegForMatch.match(/s(?:aison|eason)?[\s._-]*(\d{1,2})[\s._/-]*e(?:p(?:isode)?)?[\s._-]*(\d{1,4})/i) ||
    titleAndSegForMatch.match(/\b(\d{1,2})x(\d{1,4})\b/i);

  if (sxeMatch) {
    saison = parseInt(sxeMatch[1], 10);
    episode = parseInt(sxeMatch[2], 10);
  } else {
    const seasonOnly = `${workingTitle} ${urlPathname}`.match(/\b(?:s(?:aison|eason)[\s._/-]*(\d{1,2})|s(\d{1,2}))\b/i);
    const epOnly = titleAndSegForMatch.match(/(?:episode|chapitre|ep)[\s._/-]*(\d{1,4})\b/i);
    if (seasonOnly) saison = parseInt(seasonOnly[1] || seasonOnly[2], 10);
    if (epOnly) {
      episode = parseInt(epOnly[1], 10);
      if (saison === 0) saison = 1;
    } else {
      // French streaming anime/episode convention:
      // 1) Explicit separator in title anchored at end ("... - 01 VOSTFR", "... - 05", "... - 05 (VF)")
      // 2) Only the final episode URL segment (never parent series slug like /anime/shingeki-no-kyojin-2-vf/)
      const hasDistinctEpisodeSeg =
        !isSeriesOverviewUrl &&
        Boolean(lastPathSeg) &&
        lastPathSeg.toLowerCase() !== parentPathSeg.toLowerCase();

      const trailingEp =
        workingTitle.match(/[-–:]\s*(\d{1,4})(?:\s*\(?\s*(?:vostfr|vf|vosta|multi|vo)\s*\)?)?\s*$/i) ||
        (hasDistinctEpisodeSeg
          ? lastPathSeg.match(/[-_](\d{1,4})-(?:vostfr|vf|vosta|multi|vo)$/i) ||
            lastPathSeg.match(/[-_](\d{1,4})$/i)
          : null) ||
        (!isSeriesOverviewUrl && pathSegments.length >= 3
          ? workingTitle.match(/\s+(\d{1,4})\s+(?:vostfr|vf|vosta|multi|vo)\s*$/i)
          : null);

      if (trailingEp) {
        const num = parseInt(trailingEp[1], 10);
        // Guard against treating a release year (1920..2035) as an episode number
        if (num > 0 && !(num >= 1920 && num <= 2035)) {
          episode = num;
          if (saison === 0) saison = 1;
        }
      }
    }
  }

  // Detect media_type
  let media_type: MediaType = 'film';
  if (
    /\b(anime|animes|animé|animés|vostfr|shonen|seinen|isekai|ona|ova)\b/i.test(combined) ||
    /\/animes?\//i.test(urlPathname)
  ) {
    media_type = 'anime';
  } else if (
    saison > 0 ||
    episode > 0 ||
    /\/series?\//i.test(urlPathname) ||
    /\b(série|serie|saison|season|episode)\b/i.test(combined)
  ) {
    media_type = 'serie';
  }

  // Year extraction (1920..2035)
  const yearMatch = `${rawTitle} ${contextText}`.match(/\b(19[2-9]\d|20[0-3]\d)\b/);
  const annee = yearMatch ? parseInt(yearMatch[1], 10) : null;

  // TMDB ID if present in metadata/URL
  const tmdbMatch = `${contextText}`.match(/themoviedb\.org\/(?:movie|tv)\/(\d+)|tmdb[_-]?id["':=\s]+(\d+)/i);
  const tmdb_id = tmdbMatch ? (tmdbMatch[1] || tmdbMatch[2]) : null;

  // Clean title (remove SEO/site prefixes & suffixes, keep episode number & language when episode page)
  let cleanTitle = cleanSeoTitle(workingTitle)
    .replace(/\s*-\s*\d{1,4}\s*$/i, (full, offset, str) => {
      // Strip duplicate trailing "- 01" when "01 VOSTFR" is already in the title (e.g., "Title - 01 VOSTFR - 01")
      return /\d+\s*(?:vostfr|vf|vosta|multi)/i.test(str.slice(0, offset)) ? '' : full;
    })
    .replace(/\s+/g, ' ')
    .trim();

  if (!cleanTitle) {
    const lastSeg = urlPathname.split('/').filter(Boolean).pop() || 'media';
    cleanTitle = lastSeg.replace(/[-_]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
  }

  // Series base title (pure title for TMDB poster matching & catalog grouping: no SEO, no episode, no (VF)/(VOSTFR))
  let titre_serie = cleanTitle
    .replace(/\s*[-–:]?\s*s(?:aison|eason)?\s*\d{1,2}\s*e(?:p(?:isode)?)?\s*\d{1,4}.*$/i, '')
    .replace(/\s*[-–:]?\s*(?:episode|ep|chapitre)\s*\d{1,4}.*$/i, '')
    .replace(/\s*[-–:]\s*\d{1,4}\s*(?:vostfr|vf|vosta|multi|vo)?\s*$/i, '')
    .replace(/\s*[-–:]?\s*s(?:aison|eason)\s*\d{1,2}\s*$/i, '')
    .replace(/\s*\(\s*(?:vostfr|vf|vosta|multi|vo|fr|subfr)\s*\)\s*$/i, '')
    .replace(/\s*\b(?:vostfr|vf|vosta|multi)\b\s*$/i, '')
    .replace(/\s*\(\d{4}\)\s*$/, '')
    .trim();

  titre_serie = cleanSeoTitle(titre_serie)
    .replace(/\s*\(\s*(?:vostfr|vf|vosta|multi|vo|fr|subfr)\s*\)\s*$/i, '')
    .replace(/\s*\b(?:vostfr|vf|vosta|multi)\b\s*$/i, '')
    .trim();

  if (!titre_serie) titre_serie = cleanTitle;

  // For overview / non-episode anime pages, remove trailing language tag "(VF)"/"VOSTFR" from titre too so it's pure
  if (media_type === 'anime' && saison === 0 && episode === 0) {
    cleanTitle = titre_serie;
  }

  const code_episode = saison > 0 || episode > 0 ? `S${pad2(saison || 1)}E${pad2(episode)}` : '';
  const slug = slugify(`${titre_serie}${code_episode ? `-${code_episode}` : ''}`) || 'media';
  const cle_tri = `${slugify(titre_serie)}#${code_episode || '0000'}`;

  return {
    media_type,
    titre: cleanTitle,
    titre_serie,
    saison,
    episode,
    code_episode,
    annee,
    slug,
    cle_tri,
    tmdb_id,
  };
}

export function sortLecteursDeterministic<
  T extends {
    qualite: QualiteType;
    langue: LangueType;
    nom_serveur: string;
  }
>(items: T[]): T[] {
  return [...items].sort((a, b) => {
    const qDiff = (QUALITY_RANK[b.qualite] ?? 0) - (QUALITY_RANK[a.qualite] ?? 0);
    if (qDiff !== 0) return qDiff;

    const lDiff = (LANG_RANK[b.langue] ?? 0) - (LANG_RANK[a.langue] ?? 0);
    if (lDiff !== 0) return lDiff;

    const numA = parseInt(a.nom_serveur.match(/\d+/)?.[0] || '999', 10);
    const numB = parseInt(b.nom_serveur.match(/\d+/)?.[0] || '999', 10);
    if (numA !== numB) return numA - numB;

    return a.nom_serveur.localeCompare(b.nom_serveur, 'fr');
  });
}

export function deduplicatePlayers(candidates: ExtractedPlayerCandidate[]): ExtractedPlayerCandidate[] {
  const seen = new Map<string, ExtractedPlayerCandidate>();
  for (const c of candidates) {
    const key = c.url_iframe.trim();
    if (!key) continue;
    const existing = seen.get(key);
    if (!existing) {
      seen.set(key, c);
    } else {
      // Keep the one with richer quality/language metadata
      const betterQuality =
        getQualityRank(c.qualite) > getQualityRank(existing.qualite) ? c.qualite : existing.qualite;
      const betterLang =
        (LANG_RANK[c.langue] ?? 0) > (LANG_RANK[existing.langue] ?? 0) ? c.langue : existing.langue;
      seen.set(key, {
        ...existing,
        qualite: betterQuality,
        langue: betterLang,
      });
    }
  }
  return sortLecteursDeterministic(Array.from(seen.values()));
}
