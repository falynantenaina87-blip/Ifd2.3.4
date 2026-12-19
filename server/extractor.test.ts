import test from 'node:test';
import assert from 'node:assert/strict';
import {
  cleanSeoTitle,
  normalizeLanguage,
  normalizeMediaMetadata,
  normalizeProvider,
  normalizeQuality,
  sortLecteursDeterministic,
  validateExternalUrl,
} from './normalizer.ts';
import {
  discoverDirectoryLinksFromHtml,
  discoverEpisodeUrlsFromHtml,
  extractDleNewsId,
  extractPlayersFromHtml,
  filterSameSeriesUrls,
  filterSitemapEntries,
  isLikelyNonFilmUrl,
  parseDleFilmApiJson,
  parseHlsResolution,
  parseSitemapXml,
  prioritizeAndFilterSubSitemaps,
  probeEmbedAvailability,
} from './extractor.ts';
import {
  BoundedCookieJar,
  getSourceCookieForUrl,
  mergeCookieHeaders,
  sourceFetch,
} from './httpClient.ts';
import { clampAutopilotSettings, detectSystemRamMb, resolvePowerProfile } from './power.ts';

test('normalizeMediaMetadata detects film, serie, anime and cle_tri', () => {
  const film = normalizeMediaMetadata(
    'https://site.example/films/dune-deuxieme-partie-2024',
    'Dune: Deuxième Partie (2024)',
    'tmdb_id=693134'
  );
  assert.equal(film.media_type, 'film');
  assert.equal(film.annee, 2024);
  assert.equal(film.tmdb_id, '693134');
  assert.equal(film.cle_tri, 'dune-deuxieme-partie#0000');

  const serie = normalizeMediaMetadata(
    'https://site.example/series/severance/saison-1-episode-3',
    'Severance S01E03',
    ''
  );
  assert.equal(serie.media_type, 'serie');
  assert.equal(serie.saison, 1);
  assert.equal(serie.episode, 3);
  assert.equal(serie.code_episode, 'S01E03');
  assert.equal(serie.cle_tri, 'severance#S01E03');

  const anime = normalizeMediaMetadata(
    'https://site.example/animes/frieren/episode-12',
    'Frieren Episode 12 VOSTFR',
    ''
  );
  assert.equal(anime.media_type, 'anime');
  assert.equal(anime.saison, 1);
  assert.equal(anime.episode, 12);
  assert.equal(anime.code_episode, 'S01E12');

  // SEO wrapper cleaning (Voiranime / French streaming sites) without corrupting real title words
  assert.equal(cleanSeoTitle('regarder gratuitement One Piece full HD sur Voiranime'), 'One Piece');
  assert.equal(cleanSeoTitle('Regarder gratuitement One Piece en full HD sur Voiranime.cx'), 'One Piece');
  assert.equal(cleanSeoTitle('Regarder gratuitement Naruto (VF) en HD- Voiranime'), 'Naruto (VF)');
  assert.equal(cleanSeoTitle('Re:Zero kara Hajimeru Isekai Seikatsu'), 'Re:Zero kara Hajimeru Isekai Seikatsu');
  assert.equal(cleanSeoTitle('Regard'), 'Regard');

  const seoOverview = normalizeMediaMetadata(
    'https://voiranime.example/anime/one-piece/',
    'Regarder gratuitement One Piece en full HD sur Voiranime',
    ''
  );
  assert.equal(seoOverview.media_type, 'anime');
  assert.equal(seoOverview.titre, 'One Piece');
  assert.equal(seoOverview.titre_serie, 'One Piece');

  const seoVfOverview = normalizeMediaMetadata(
    'https://voiranime.example/anime/naruto-vf/',
    'Regarder gratuitement Naruto (VF) en HD- Voiranime',
    ''
  );
  assert.equal(seoVfOverview.titre, 'Naruto');
  assert.equal(seoVfOverview.titre_serie, 'Naruto');

  const seoEpisode = normalizeMediaMetadata(
    'https://voiranime.example/anime/one-piece/one-piece-1122-vostfr/',
    'Regarder gratuitement One Piece - 1122 VOSTFR en Full HD sur Voiranime',
    ''
  );
  assert.equal(seoEpisode.titre_serie, 'One Piece');
  assert.equal(seoEpisode.episode, 1122);
  assert.equal(seoEpisode.code_episode, 'S01E1122');

  const rezero = normalizeMediaMetadata(
    'https://voiranime.example/anime/re-zero/',
    'Re:Zero kara Hajimeru Isekai Seikatsu',
    ''
  );
  assert.equal(rezero.titre, 'Re:Zero kara Hajimeru Isekai Seikatsu');
  assert.equal(rezero.titre_serie, 'Re:Zero kara Hajimeru Isekai Seikatsu');
});

test('normalizeProvider, language, quality, and deterministic sort', () => {
  assert.equal(normalizeProvider('https://vidmoly.to/embed-123.html'), 'Vidmoly');
  assert.equal(normalizeProvider('https://video.sibnet.ru/shell.php?videoid=1'), 'Sibnet');
  assert.equal(normalizeLanguage('Lecteur 1 VOSTFR HD'), 'VOSTFR');
  assert.equal(normalizeLanguage('Version VF 1080p'), 'VF');
  assert.equal(normalizeQuality('Stream 4K UHD'), '4K');
  assert.equal(normalizeQuality('Full HD 1080p'), '1080p');

  const sorted = sortLecteursDeterministic([
    { qualite: '720p', langue: 'VOSTFR', nom_serveur: 'Lecteur 2' },
    { qualite: '4K', langue: 'VF', nom_serveur: 'Lecteur 3' },
    { qualite: '1080p', langue: 'VF', nom_serveur: 'Lecteur 1' },
  ]);
  assert.equal(sorted[0].qualite, '4K');
  assert.equal(sorted[1].qualite, '1080p');
  assert.equal(sorted[2].qualite, '720p');
});

test('validateExternalUrl blocks SSRF private and local hosts', () => {
  assert.doesNotThrow(() => validateExternalUrl('https://catalogue.example.org/film/1'));
  assert.throws(() => validateExternalUrl('http://127.0.0.1:3000/secret'));
  assert.throws(() => validateExternalUrl('http://localhost/admin'));
  assert.throws(() => validateExternalUrl('http://169.254.169.254/latest/meta-data'));
  assert.throws(() => validateExternalUrl('http://192.168.1.10/'));
  assert.throws(() => validateExternalUrl('javascript:alert(1)'));
});

test('parseSitemapXml and filterSitemapEntries exclude editorial and parent showcase URLs', () => {
  const indexXml = `<?xml version="1.0" encoding="UTF-8"?>
  <sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
    <sitemap><loc>https://site.example/post-sitemap.xml</loc></sitemap>
  </sitemapindex>`;
  const idx = parseSitemapXml(indexXml, 'https://site.example/sitemap_index.xml');
  assert.deepEqual(idx.subSitemaps, ['https://site.example/post-sitemap.xml']);

  const urlsetXml = `<?xml version="1.0" encoding="UTF-8"?>
  <urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
    <url><loc>https://site.example/category/action</loc></url>
    <url><loc>https://site.example/series/severance</loc></url>
    <url><loc>https://site.example/series/severance/saison-1-episode-1</loc><lastmod>2026-11-01</lastmod></url>
    <url><loc>https://site.example/films/inception</loc><lastmod>2026-11-02</lastmod></url>
  </urlset>`;
  const parsed = parseSitemapXml(urlsetXml, 'https://site.example/post-sitemap.xml');
  const filtered = filterSitemapEntries(parsed.entries);
  const urls = filtered.map((e) => e.url);
  assert.equal(urls.includes('https://site.example/category/action'), false);
  assert.equal(urls.includes('https://site.example/series/severance'), false);
  assert.equal(urls.includes('https://site.example/series/severance/saison-1-episode-1'), true);
  assert.equal(urls.includes('https://site.example/films/inception'), true);
});

test('extractPlayersFromHtml extracts iframes, lazy attrs, noscript, buttons, and JS sources', () => {
  const html = `<!doctype html>
  <html><head><title>Sample Anime Episode 4</title></head>
  <body>
    <iframe data-lazy-src="https://vidmoly.example.net/embed-1.html" data-lang="VOSTFR" data-quality="1080p"></iframe>
    <noscript><iframe src="https://uqload.example.net/embed-2.html"></iframe></noscript>
    <button data-iframe="https://filemoon.example.net/e/3" data-lang="VF" data-quality="720p">Filemoon</button>
    <script>
      var thisChapterSources = [
        { server: "Voe", lang: "MULTI", quality: "4K", url: "https://voe.example.net/e/4" }
      ];
      var resolver = "/wp-json/mediaplayer/v1/resolve?id=99";
    </script>
  </body></html>`;

  const extracted = extractPlayersFromHtml(html, 'https://site.example/animes/demo/episode-4');
  assert.equal(extracted.lecteurs.length, 4);
  assert.equal(extracted.lecteurs[0].qualite, '4K');
  assert.equal(extracted.resolveEndpoints.length, 1);
  assert.equal(
    extracted.resolveEndpoints[0],
    'https://site.example/wp-json/mediaplayer/v1/resolve?id=99'
  );
});

test('probeEmbedAvailability and parseHlsResolution never mark links dead and parse m3u8', () => {
  assert.equal(probeEmbedAvailability(404, 'Not Found'), 'warning');
  assert.equal(probeEmbedAvailability(410, 'Gone'), 'warning');
  assert.equal(probeEmbedAvailability(200, 'Sorry, this video was deleted by owner.'), 'warning');
  assert.equal(probeEmbedAvailability(403, 'Cloudflare'), 'deferred');
  assert.equal(probeEmbedAvailability(429, 'Rate limited'), 'deferred');
  assert.equal(probeEmbedAvailability(503, 'Service unavailable'), 'deferred');
  assert.equal(probeEmbedAvailability(200, '<video src="ok.mp4"></video>'), 'ok');

  const m3u8 = `#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=1500000,RESOLUTION=1280x720
720p.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=4500000,RESOLUTION=1920x1080
1080p.m3u8`;
  assert.equal(parseHlsResolution(m3u8), '1080p');
});

test('resolvePowerProfile and clampAutopilotSettings scale from Render Free to Pro and enforce seconds', () => {
  const freeAuto = resolvePowerProfile('auto', { isRenderEnv: true, systemRamMb: 512, envRenderPlan: '' });
  assert.equal(freeAuto.effectivePlan, 'free');
  assert.equal(freeAuto.maxConcurrency, 4);
  assert.equal(freeAuto.memoryCircuitBreakerMb, 380);

  const proAuto = resolvePowerProfile('auto', { isRenderEnv: true, systemRamMb: 4096, envRenderPlan: '' });
  assert.equal(proAuto.effectivePlan, 'pro');
  assert.equal(proAuto.maxConcurrency, 50);
  assert.equal(proAuto.memoryCircuitBreakerMb, 3200);

  const standard = clampAutopilotSettings({
    power_plan: 'standard',
    interval_seconds: 0.01,
    concurrency: 15,
    delay_ms: 50,
  });
  assert.equal(standard.interval_seconds, 0.1);
  assert.equal(standard.concurrency, 15);
  assert.equal(standard.delay_ms, 50);

  const halfSec = clampAutopilotSettings({
    power_plan: 'free',
    interval_seconds: 0.5,
    concurrency: 20,
    delay_ms: 0,
  });
  assert.equal(halfSec.concurrency, 4);
  assert.equal(halfSec.interval_seconds, 0.5);
});

test('detectSystemRamMb respects Linux container cgroup limits (512 MB Render Free)', () => {
  const ramCgroupV2 = detectSystemRamMb({
    hostTotalBytes: 32 * 1024 * 1024 * 1024, // 32 GB physical host
    readFileSync: (p) => {
      if (p === '/sys/fs/cgroup/memory.max') return String(512 * 1024 * 1024);
      throw new Error('ENOENT');
    },
  });
  assert.equal(ramCgroupV2, 512);

  const autoOnRenderFree = resolvePowerProfile('auto', {
    isRenderEnv: true,
    systemRamMb: ramCgroupV2,
    envRenderPlan: '',
  });
  assert.equal(autoOnRenderFree.effectivePlan, 'free');
  assert.equal(autoOnRenderFree.sqliteCacheKb, 2000);
  assert.equal(autoOnRenderFree.memoryCircuitBreakerMb, 380);

  const ramUnlimited = detectSystemRamMb({
    hostTotalBytes: 4 * 1024 * 1024 * 1024,
    readFileSync: () => 'max\n',
  });
  assert.equal(ramUnlimited, 4096);
});

test('parseSitemapXml decodes XML entities/CDATA and filterSitemapEntries scales O(N) on 25,000 URLs', () => {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
  <urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
    <url><loc><![CDATA[https://site.example/animes/one-piece]]></loc></url>
    <url><loc>https://site.example/animes/one-piece/episode-1?a=1&amp;b=2</loc><lastmod>2026-12-01</lastmod></url>
  </urlset>`;
  const parsed = parseSitemapXml(xml, 'https://site.example/sitemap.xml');
  assert.equal(parsed.entries.length, 2);
  assert.equal(parsed.entries[1].url, 'https://site.example/animes/one-piece/episode-1?a=1&b=2');

  const bigBatch: Array<{ url: string; lastmod: string | null }> = [];
  for (let i = 0; i < 5000; i++) {
    bigBatch.push({ url: `https://site.example/animes/serie-${i}`, lastmod: null });
    for (let ep = 1; ep <= 4; ep++) {
      bigBatch.push({ url: `https://site.example/animes/serie-${i}/episode-${ep}`, lastmod: '2026-12-01' });
    }
  }
  const t0 = Date.now();
  const filtered = filterSitemapEntries(bigBatch);
  const elapsedMs = Date.now() - t0;

  assert.equal(filtered.length, 20000);
  assert.ok(elapsedMs < 1500, `Expected O(N) filter under 1500ms, got ${elapsedMs}ms`);
});

test('prioritizeAndFilterSubSitemaps drops taxonomy sitemaps and keeps chapter sitemaps first with overview fallback', () => {
  const subs = [
    'https://source1.test/category-sitemap.xml',
    'https://source1.test/wp-manga-sitemap1.xml',
    'https://source1.test/wp-manga-sitemap2.xml',
    'https://source1.test/wp-manga-chapters-sitemap1.xml',
    'https://source1.test/wp-manga-chapters-sitemap2.xml',
    'https://source1.test/author-sitemap.xml',
  ];
  const filtered = prioritizeAndFilterSubSitemaps(subs);
  assert.deepEqual(filtered, [
    'https://source1.test/wp-manga-chapters-sitemap1.xml',
    'https://source1.test/wp-manga-chapters-sitemap2.xml',
    'https://source1.test/wp-manga-sitemap1.xml',
    'https://source1.test/wp-manga-sitemap2.xml',
  ]);
});

test('extractPlayersFromHtml ignores YouTube trailers and extracts multi-host select/script/base64 players', () => {
  const showcaseHtml = `<!doctype html><html><head><title>DARK MACHINE: The Animation</title></head><body>
    <div class="trailer"><iframe src="https://www.youtube.com/embed/P8FfvDLyMrY?enablejsapi=1"></iframe></div>
  </body></html>`;
  const showcase = extractPlayersFromHtml(showcaseHtml, 'https://source1.test/anime/dark-machine-the-animation/');
  assert.equal(showcase.lecteurs.length, 0);

  const b64Voe = Buffer.from('<iframe src="https://embed5-voe.test/e/oksmizzwnmr3"></iframe>').toString('base64');
  const episodeHtml = `<!doctype html><html><head><title>DARK MACHINE The Animation - 01 VOSTFR</title></head><body>
    <select class="selectpicker host-select" name="host">
      <option selected value="LECTEUR myTV">LECTEUR myTV</option>
      <option value="LECTEUR MOON" data-url="https://host4.test/e/p51mvuse5rw8">LECTEUR MOON</option>
      <option value="LECTEUR VOE">LECTEUR VOE</option>
      <option value="https://source1.test/anime/dark-machine-the-animation/dark-machine-the-animation-01-vostfr/?host=LECTEUR+Stape">LECTEUR Stape</option>
    </select>
    <div class="reading-content">
      <iframe src="https://embed2-voe.test/embed-1oika08pkmwq.html"></iframe>
    </div>
    <script>
      var hostsMap = {
        "LECTEUR VOE": atob("${b64Voe}"),
        "LECTEUR ALT": "https:\\/\\/mirror.example.net\\/e\\/abc123"
      };
    </script>
  </body></html>`;

  const ep = extractPlayersFromHtml(
    episodeHtml,
    'https://source1.test/anime/dark-machine-the-animation/dark-machine-the-animation-01-vostfr/'
  );
  const urls = ep.lecteurs.map((l) => l.url_iframe);
  assert.equal(urls.includes('https://embed2-voe.test/embed-1oika08pkmwq.html'), true);
  assert.equal(urls.includes('https://host4.test/e/p51mvuse5rw8'), true);
  assert.equal(urls.includes('https://embed5-voe.test/e/oksmizzwnmr3'), true);
  assert.equal(urls.includes('https://mirror.example.net/e/abc123'), true);
  assert.equal(
    (ep.hostOptions || []).some((o) => o.paramName === '__url__' && o.value.includes('LECTEUR+Stape')),
    true
  );
});

test('extractPlayersFromHtml extracts video/source, anchor host switchers, DooPlay targets, and base64 JSON', () => {
  const b64Json = Buffer.from(
    JSON.stringify([{ server: 'Vidmoly', lang: 'VOSTFR', quality: '1080p', url: 'https://vidmoly.example/embed-b64.html' }])
  ).toString('base64');

  const html = `<!doctype html><html><head><title>Naruto Shippuden - 01 VOSTFR</title></head><body>
    <div class="host-links">
      <a href="?host=LECTEUR+ALT">LECTEUR ALT</a>
    </div>
    <ul>
      <li class="dooplay_player_option" data-post="555" data-nume="1" data-type="tv">Serveur 1</li>
      <li class="dooplay_player_option" data-post="555" data-nume="trailer" data-type="tv">Trailer</li>
    </ul>
    <video><source src="https://cdn.example.net/episodes/naruto-01.mp4" res="720p"></video>
    <button data-player="https://sendvid.example.net/embed/n01" data-lang="VF">Sendvid</button>
    <script>
      var encoded = atob("${b64Json}");
    </script>
  </body></html>`;

  const res = extractPlayersFromHtml(html, 'https://source1.test/anime/naruto-shippuden/episode-01/');
  const urls = res.lecteurs.map((l) => l.url_iframe);
  assert.equal(urls.includes('https://cdn.example.net/episodes/naruto-01.mp4'), true);
  assert.equal(urls.includes('https://sendvid.example.net/embed/n01'), true);
  assert.equal(urls.includes('https://vidmoly.example/embed-b64.html'), true);
  assert.equal(
    (res.hostOptions || []).some((o) => o.paramName === '__url__' && o.value.includes('host=LECTEUR+ALT')),
    true
  );
  assert.deepEqual(res.dooPlayTargets, [{ post: '555', nume: '1', type: 'tv', label: 'Serveur 1' }]);
});

test('filterSitemapEntries preserves episodes whose slug starts with about/page/tag and normalizes French anime episodes cleanly', () => {
  const entries = [
    { url: 'https://source1.test/anime/about-the-movement/about-the-movement-01-vostfr/', lastmod: null },
    { url: 'https://source1.test/anime/page-zero/episode-02/', lastmod: null },
    { url: 'https://source1.test/about/', lastmod: null },
    { url: 'https://source1.test/category/shonen/', lastmod: null },
  ];
  const filtered = filterSitemapEntries(entries).map((e) => e.url);
  assert.equal(filtered.includes('https://source1.test/anime/about-the-movement/about-the-movement-01-vostfr/'), true);
  assert.equal(filtered.includes('https://source1.test/anime/page-zero/episode-02/'), true);
  assert.equal(filtered.includes('https://source1.test/about/'), false);
  assert.equal(filtered.includes('https://source1.test/category/shonen/'), false);

  const animeEp = normalizeMediaMetadata(
    'https://source1.test/anime/dark-machine-the-animation/dark-machine-the-animation-01-vostfr/',
    'DARK MACHINE The Animation - 01 VOSTFR - 01',
    ''
  );
  assert.equal(animeEp.media_type, 'anime');
  assert.equal(animeEp.titre_serie, 'DARK MACHINE The Animation');
  assert.equal(animeEp.saison, 1);
  assert.equal(animeEp.episode, 1);
  assert.equal(animeEp.code_episode, 'S01E01');

  const highEp = normalizeMediaMetadata(
    'https://source1.test/anime/one-piece/one-piece-1122-vostfr/',
    'One Piece - 1122 VOSTFR',
    ''
  );
  assert.equal(highEp.titre_serie, 'One Piece');
  assert.equal(highEp.episode, 1122);
  assert.equal(highEp.code_episode, 'S01E1122');

  const seasonAnime = normalizeMediaMetadata(
    'https://source1.test/anime/jujutsu-kaisen-saison-2-vostfr/jujutsu-kaisen-saison-2-05-vostfr/',
    'Jujutsu Kaisen Saison 2 - 05 VOSTFR',
    ''
  );
  assert.equal(seasonAnime.media_type, 'anime');
  assert.equal(seasonAnime.titre_serie, 'Jujutsu Kaisen');
  assert.equal(seasonAnime.saison, 2);
  assert.equal(seasonAnime.episode, 5);
  assert.equal(seasonAnime.code_episode, 'S02E05');

  const movieWithYear = normalizeMediaMetadata(
    'https://source1.test/films/dune-2024',
    'Dune - 2024',
    ''
  );
  assert.equal(movieWithYear.media_type, 'film');
  assert.equal(movieWithYear.episode, 0);
  assert.equal(movieWithYear.annee, 2024);

  // Sequel-numbered VF series (/anime/shingeki-no-kyojin-2-vf/...) must NOT confuse -2-vf or -3-vf in parent folder as episode number
  const snk2Overview = normalizeMediaMetadata(
    'https://voiranime.cx/anime/shingeki-no-kyojin-2-vf/',
    'Shingeki no Kyojin 2 (VF)',
    ''
  );
  assert.equal(snk2Overview.episode, 0);
  assert.equal(snk2Overview.code_episode, '');

  const snk2Ep5 = normalizeMediaMetadata(
    'https://voiranime.cx/anime/shingeki-no-kyojin-2-vf/shingeki-no-kyojin-2-05-vf/',
    'Shingeki no Kyojin 2 (VF)',
    ''
  );
  assert.equal(snk2Ep5.episode, 5);
  assert.equal(snk2Ep5.code_episode, 'S01E05');

  const snk2SaisonEp5 = normalizeMediaMetadata(
    'https://voiranime.cx/anime/shingeki-no-kyojin-2-vf/shingeki-no-kyojin-saison-2-05-vf/',
    'Shingeki no Kyojin 2 (VF) - 05',
    ''
  );
  assert.equal(snk2SaisonEp5.saison, 2);
  assert.equal(snk2SaisonEp5.episode, 5);
  assert.equal(snk2SaisonEp5.code_episode, 'S02E05');

  const snk2VfAltSlug = normalizeMediaMetadata(
    'https://voiranime.cx/anime/shingeki-no-kyojin-2-vf/shingeki-no-kyojin-2-vf-09/',
    'Shingeki no Kyojin 2 VF - 09',
    ''
  );
  assert.equal(snk2VfAltSlug.episode, 9);
  assert.equal(snk2VfAltSlug.code_episode, 'S01E09');

  const snk3Ep11 = normalizeMediaMetadata(
    'https://voiranime.cx/anime/shingeki-no-kyojin-3-vf/shingeki-no-kyojin-3-11-vf/',
    'Shingeki no Kyojin 3 (VF) - 11',
    ''
  );
  assert.equal(snk3Ep11.episode, 11);
  assert.equal(snk3Ep11.code_episode, 'S01E11');

  // Yoast / Schema.org JSON-LD must NEVER be extracted as fake lecteurs
  const overviewWithJsonLd = extractPlayersFromHtml(
    `<!doctype html><html><head>
      <meta property="og:title" content="Regarder gratuitement Shingeki no Kyojin 2 (VF) en HD - Voiranime" />
      <script type="application/ld+json">{
        "@context": "https://schema.org",
        "@graph": [
          { "@type": "WebSite", "url": "https://voiranime.cx/", "potentialAction": { "@type": "SearchAction", "target": "https://www.google.com/search?q=test" } }
        ]
      }</script>
    </head><body><h1>Shingeki no Kyojin 2 (VF)</h1></body></html>`,
    'https://voiranime.cx/anime/shingeki-no-kyojin-2-vf/'
  );
  assert.equal(overviewWithJsonLd.lecteurs.length, 0);
  assert.equal(overviewWithJsonLd.episode, 0);

  // When h1 lacks episode number, og:title preserves episode number
  const epWithGenericH1 = extractPlayersFromHtml(
    `<!doctype html><html><head>
      <meta property="og:title" content="Regarder gratuitement Shingeki no Kyojin 2 (VF) - 07 en Full HD sur Voiranime" />
    </head><body><h1>Shingeki no Kyojin 2 (VF)</h1><iframe src="https://vidmoly.test/embed-ep07.html"></iframe></body></html>`,
    'https://voiranime.cx/anime/shingeki-no-kyojin-2-vf/shingeki-no-kyojin-2-07-vf/'
  );
  assert.equal(epWithGenericH1.episode, 7);
  assert.equal(epWithGenericH1.lecteurs.length, 1);
});

test('Madara episode & overview pages discover all episodes, all 7 hosts, and directory links', () => {
  const episodeHtml = `<!doctype html>
  <html><head><title>Bleach - 001 VF - 001</title></head>
  <body class="postid-9876">
    <select class="selectpicker host-select">
      <option selected value="LECTEUR myTV" data-redirect="?host=LECTEUR+myTV">LECTEUR myTV</option>
      <option value="LECTEUR MOON">LECTEUR MOON</option>
      <option value="LECTEUR SB">LECTEUR SB</option>
      <option value="LECTEUR VOE">LECTEUR VOE</option>
      <option value="LECTEUR Stape">LECTEUR Stape</option>
      <option value="LECTEUR Vm">LECTEUR Vm</option>
      <option value="LECTEUR Send">LECTEUR Send</option>
    </select>
    <select class="c-selectpicker selectpicker_chapter">
      <option data-redirect="https://source1.test/anime/bleach-vf/bleach-001-vf/" selected>001</option>
      <option data-redirect="https://source1.test/anime/bleach-vf/bleach-002-vf/">002</option>
      <option value="bleach-003-vf">003</option>
    </select>
    <a class="btn next_page" href="https://source1.test/anime/bleach-vf/bleach-002-vf/">Next</a>
    <div class="reading-content">
      <iframe src="https://embed2-voe.test/embed-nwno0nn3drg3.html"></iframe>
    </div>
    <script>
      var hosts = {
        'LECTEUR MOON': '<iframe src="https://host4.test/e/inkauczjmshj"></iframe>',
        'LECTEUR SB': { url: 'https://hostsb.test/e/111222' },
        'LECTEUR VOE': 'https://embed6-voe.test/e/ez6ttz7kce0u',
        'LECTEUR Stape': '<iframe src="https://embed17-streamtape.test/e/pj1lWylkO4crrb7"></iframe>',
        'LECTEUR Vm': 'https://vidmoly.test/embed-abc.html',
        'LECTEUR Send': 'https://sendvid.test/embed/xyz'
      };
    </script>
  </body></html>`;

  const extracted = extractPlayersFromHtml(
    episodeHtml,
    'https://source1.test/anime/bleach-vf/bleach-001-vf/'
  );
  assert.equal(extracted.lecteurs.length, 7);
  assert.equal(extracted.totalHostOptionsCount, 7);
  assert.equal(extracted.madaraMangaId, '9876');
  assert.equal(extracted.lecteurs.every((l) => l.langue === 'VF'), true);
  assert.deepEqual(extracted.discoveredEpisodeUrls, [
    'https://source1.test/anime/bleach-vf/bleach-002-vf/',
    'https://source1.test/anime/bleach-vf/bleach-003-vf/',
  ]);

  const homeHtml = `<html><body>
    <a href="https://source1.test/liste-danimes/">LISTE</a>
    <a href="https://source1.test/nouveaux-ajouts/">NOUVEAU</a>
    <a href="https://source1.test/anime/red-river/">Red River</a>
  </body></html>`;
  const dir = discoverDirectoryLinksFromHtml(homeHtml, 'https://source1.test/');
  assert.equal(dir.directoryPages.includes('https://source1.test/liste-danimes/'), true);
  assert.equal(dir.directoryPages.includes('https://source1.test/nouveaux-ajouts/'), true);
  assert.equal(dir.mediaPages.includes('https://source1.test/anime/red-river/'), true);

  const overviewEps = discoverEpisodeUrlsFromHtml(
    `<html><body>
      <li class="wp-manga-chapter"><a href="https://source1.test/anime/red-river/red-river-01-vostfr/">01</a></li>
      <li class="wp-manga-chapter"><a href="https://source1.test/anime/red-river/red-river-23-vostfr/">23</a></li>
    </body></html>`,
    'https://source1.test/anime/red-river/'
  );
  assert.deepEqual(overviewEps, [
    'https://source1.test/anime/red-river/red-river-01-vostfr/',
    'https://source1.test/anime/red-river/red-river-23-vostfr/',
  ]);

  const filteredSeries = filterSameSeriesUrls('https://source1.test/anime/red-river/', [
    'https://source1.test/anime/red-river/',
    'https://source1.test/anime/red-river/red-river-01-vostfr/',
    'https://source1.test/anime/other-anime/other-01-vostfr/',
    'https://other.test/anime/red-river/red-river-02-vostfr/',
  ]);
  assert.deepEqual(filteredSeries, [
    'https://source1.test/anime/red-river/red-river-01-vostfr/',
  ]);
});

test('post-deployment hydration skips already-indexed animes and trailing-slash variants', async (t) => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const tmpDbPath = path.join(os.tmpdir(), `mediaindex-test-${process.pid}-${Date.now()}.db`);
  process.env.SQLITE_DB_PATH = tmpDbPath;

  try {
    const dbMod = await import('./db.ts');
    dbMod.initSchema();

    // Simulate Supabase hydration restoring films (with trailing slash) and sitemap_entries (with last_scanned_at = NULL)
    dbMod.insertHydratedFilmsBatch([
      {
        id: 101,
        media_type: 'anime',
        titre: 'Red River 01 VOSTFR',
        titre_serie: 'Red River',
        saison: 1,
        episode: 1,
        code_episode: 'S01E01',
        annee: null,
        slug: 'red-river-01-vostfr',
        cle_tri: 'red-river#S01E01',
        tmdb_id: null,
        url_source: 'https://source1.test/anime/red-river/red-river-01-vostfr/',
        lastmod: '2026-12-01',
        date_ajout: '2026-12-01T00:00:00.000Z',
      },
    ]);

    dbMod.insertSitemapEntriesBatch([
      { url: 'https://source1.test/anime/red-river/red-river-01-vostfr/', lastmod: '2026-12-02' },
      { url: 'https://source1.test/anime/red-river/red-river-01-vostfr', lastmod: '2026-12-02' },
      { url: 'https://source1.test/anime/red-river/red-river-02-vostfr/', lastmod: '2026-12-02' },
    ]);

    const marked = dbMod.markExistingFilmsAsScanned();
    assert.equal(marked, 2);

    const pendingCount = dbMod.getPendingUrlsCount();
    assert.equal(pendingCount, 1);

    const queue = dbMod.getUrlsForExtraction(false, 100);
    assert.deepEqual(
      queue.map((q) => q.url),
      ['https://source1.test/anime/red-river/red-river-02-vostfr/']
    );

    // Dynamically discovering episode 01 again should not re-queue it
    const newlyInserted = dbMod.insertNewDiscoveredSitemapUrls([
      'https://source1.test/anime/red-river/red-river-01-vostfr/',
      'https://source1.test/anime/red-river/red-river-03-vostfr/',
    ]);
    assert.deepEqual(newlyInserted, ['https://source1.test/anime/red-river/red-river-03-vostfr/']);

    // Verify Supabase sync resolves divergent remote film_id / lecteur id without PK/FK collisions
    const upsertedLocal = dbMod.upsertFilmAndLecteurs({
      media_type: 'anime',
      titre: 'Red River 01 VOSTFR',
      titre_serie: 'Red River',
      saison: 1,
      episode: 1,
      code_episode: 'S01E01',
      annee: null,
      slug: 'red-river-01-vostfr',
      cle_tri: 'red-river#S01E01',
      tmdb_id: null,
      url_source: 'https://source1.test/anime/red-river/red-river-01-vostfr/',
      lastmod: '2026-12-01',
      lecteurs: [
        {
          nom_serveur: 'Lecteur 1 · Vidmoly',
          fournisseur: 'Vidmoly',
          langue: 'VOSTFR',
          qualite: '1080p',
          url_iframe: 'https://vidmoly.example/embed-rr-01.html',
        },
      ],
    });
    assert.equal(upsertedLocal.film.id, 101);

    const upsertedNew = dbMod.upsertFilmAndLecteurs({
      media_type: 'anime',
      titre: 'Red River 02 VOSTFR',
      titre_serie: 'Red River',
      saison: 1,
      episode: 2,
      code_episode: 'S01E02',
      annee: null,
      slug: 'red-river-02-vostfr',
      cle_tri: 'red-river#S01E02',
      tmdb_id: null,
      url_source: 'https://source1.test/anime/red-river/red-river-02-vostfr/',
      lastmod: '2026-12-02',
      lecteurs: [
        {
          nom_serveur: 'Lecteur 1 · Filemoon',
          fournisseur: 'Filemoon',
          langue: 'VOSTFR',
          qualite: '1080p',
          url_iframe: 'https://filemoon.example/e/rr-02',
        },
      ],
    });

    const remoteFilms = new Map<string, { id: number; url_source: string }>([
      // Remote has DIFFERENT id (42) for episode 01, and id 101 is taken by another film!
      ['https://source1.test/anime/red-river/red-river-01-vostfr/', { id: 42, url_source: 'https://source1.test/anime/red-river/red-river-01-vostfr/' }],
      ['https://source1.test/other-film/', { id: 101, url_source: 'https://source1.test/other-film/' }],
    ]);
    const remoteLecteurs: Array<{ id: number; film_id: number; url_iframe: string; qualite: string }> = [
      { id: 1, film_id: 101, url_iframe: 'https://other.example/e/1', qualite: '720p' },
    ];

    const origFetch = globalThis.fetch;
    process.env.SUPABASE_URL = 'https://mock-project.supabase.co';
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'mock-service-role-key';

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const method = (init?.method || 'GET').toUpperCase();
      const parsed = new URL(urlStr);

      if (parsed.pathname === '/rest/v1/films' && method === 'GET') {
        const order = parsed.searchParams.get('order');
        if (order === 'id.desc') {
          const maxId = Math.max(0, ...Array.from(remoteFilms.values()).map((r) => r.id));
          return new Response(JSON.stringify(maxId > 0 ? [{ id: maxId }] : []), { status: 200 });
        }
        const inParam = parsed.searchParams.get('url_source') || '';
        const matched = Array.from(remoteFilms.values()).filter((r) => inParam.includes(r.url_source));
        return new Response(JSON.stringify(matched), { status: 200 });
      }

      if (parsed.pathname === '/rest/v1/films' && method === 'POST') {
        const rows = JSON.parse(String(init?.body || '[]')) as Array<{ id: number; url_source: string }>;
        for (const r of rows) {
          const conflictId = Array.from(remoteFilms.values()).find(
            (ex) => ex.id === r.id && ex.url_source !== r.url_source
          );
          if (conflictId) {
            return new Response('duplicate key value violates unique constraint "films_pkey"', { status: 409 });
          }
          remoteFilms.set(r.url_source, { id: r.id, url_source: r.url_source });
        }
        return new Response('', { status: 201 });
      }

      if (parsed.pathname === '/rest/v1/lecteurs' && method === 'GET') {
        const order = parsed.searchParams.get('order');
        if (order === 'id.desc') {
          const maxId = Math.max(0, ...remoteLecteurs.map((r) => r.id));
          return new Response(JSON.stringify(maxId > 0 ? [{ id: maxId }] : []), { status: 200 });
        }
        const filmIn = parsed.searchParams.get('film_id') || '';
        const ids = new Set(filmIn.replace(/^in\.\(|\)$/g, '').split(',').map(Number));
        const matched = remoteLecteurs.filter((l) => ids.has(l.film_id));
        return new Response(JSON.stringify(matched), { status: 200 });
      }

      if (parsed.pathname === '/rest/v1/lecteurs' && method === 'POST') {
        const rows = JSON.parse(String(init?.body || '[]')) as Array<{
          id: number;
          film_id: number;
          url_iframe: string;
          qualite: string;
        }>;
        for (const r of rows) {
          const hasFilm = Array.from(remoteFilms.values()).some((f) => f.id === r.film_id);
          if (!hasFilm) {
            return new Response('violates foreign key constraint "lecteurs_film_id_fkey"', { status: 409 });
          }
          const pkConflict = remoteLecteurs.find(
            (l) => l.id === r.id && (l.film_id !== r.film_id || l.url_iframe !== r.url_iframe)
          );
          if (pkConflict) {
            return new Response('duplicate key value violates unique constraint "lecteurs_pkey"', { status: 409 });
          }
          const idx = remoteLecteurs.findIndex((l) => l.film_id === r.film_id && l.url_iframe === r.url_iframe);
          if (idx >= 0) remoteLecteurs[idx] = r;
          else remoteLecteurs.push(r);
        }
        return new Response('', { status: 201 });
      }

      if (parsed.pathname === '/rest/v1/sitemap_entries' && method === 'POST') {
        return new Response('', { status: 201 });
      }

      return new Response('Not Found', { status: 404 });
    }) as typeof fetch;

    try {
      const supaMod = await import('./supabase.ts');
      const syncRes = await supaMod.fullSyncLocalToSupabase(() => {});
      assert.equal(syncRes.filmsSynced, 1); // Only ep 02 was missing in Supabase
      assert.equal(syncRes.lecteursSynced, 2); // Both ep 01 (remapped to film_id 42) and ep 02 (new film_id 102) synced!

      const ep01Lecteur = remoteLecteurs.find((l) => l.url_iframe === 'https://vidmoly.example/embed-rr-01.html');
      assert.ok(ep01Lecteur);
      assert.equal(ep01Lecteur.film_id, 42);
      assert.ok(ep01Lecteur.id > 1);

      const ep02Film = remoteFilms.get('https://source1.test/anime/red-river/red-river-02-vostfr/');
      assert.ok(ep02Film);
      assert.notEqual(ep02Film.id, upsertedNew.film.id === 101 ? 101 : -1);
      const ep02Lecteur = remoteLecteurs.find((l) => l.url_iframe === 'https://filemoon.example/e/rr-02');
      assert.ok(ep02Lecteur);
      assert.equal(ep02Lecteur.film_id, ep02Film.id);
    } finally {
      globalThis.fetch = origFetch;
      delete process.env.SUPABASE_URL;
      delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    }

    // Verify targeted single-anime local search and lecteurs check
    assert.equal(dbMod.isUrlAlreadyInFilmsWithLecteurs('https://source1.test/anime/red-river/red-river-01-vostfr/'), true);
    assert.equal(dbMod.isUrlAlreadyInFilmsWithLecteurs('https://source1.test/anime/red-river/red-river-03-vostfr/'), false);
    const rrUrls = dbMod.findAnimeUrlsInLocalDb('Red River');
    assert.equal(rrUrls.includes('https://source1.test/anime/red-river/red-river-01-vostfr/'), true);
    assert.equal(rrUrls.includes('https://source1.test/anime/red-river/red-river-03-vostfr/'), true);

    await t.test('zero-lecteur detection, lecteursFilter, and Supabase skip-with-lecteurs', async () => {
      // Insert an anime with 0 lecteurs + an empty sitemap anime entry
      dbMod.upsertFilmAndLecteurs({
        media_type: 'anime',
        titre: 'Bleach Episode 1',
        titre_serie: 'Bleach',
        saison: 1,
        episode: 1,
        code_episode: 'S01E01',
        annee: 2004,
        slug: 'bleach-s01e01',
        cle_tri: 'bleach#S01E01',
        tmdb_id: null,
        url_source: 'https://source1.test/anime/bleach/bleach-01-vostfr/',
        lastmod: '2026-12-03',
        lecteurs: [],
      });
      dbMod.insertSitemapEntriesBatch([
        { url: 'https://source1.test/anime/bleach/bleach-02-vostfr/', lastmod: '2026-12-03' },
      ]);
      dbMod.markSitemapEntryScanned('https://source1.test/anime/bleach/bleach-02-vostfr/', 'empty');

      const stats = dbMod.getStatsSummary(true);
      assert.equal(stats.animesZeroLecteursCount, 1);
      assert.equal(stats.zeroLecteursCount, 1);
      assert.equal(stats.emptySitemapAnimesCount, 1);

      const summary = dbMod.getZeroLecteursSummary({ mediaType: 'anime', includeEmptySitemap: true, limit: 20 });
      assert.equal(summary.zeroLecteursFilmsCount, 1);
      assert.equal(summary.emptySitemapCount, 1);
      assert.equal(summary.withLecteursIgnoredCount, 2); // Red River ep 01 & ep 02 both have lecteurs
      assert.equal(summary.zeroLecteursSeriesCount, 1); // Bleach has 0 lecteurs across all episodes

      const targetUrls = dbMod.getZeroLecteursTargetUrls({ mediaType: 'anime', includeEmptySitemap: true, limit: 50 });
      const urlsOnly = targetUrls.map((u) => u.url);
      assert.equal(urlsOnly.includes('https://source1.test/anime/bleach/bleach-01-vostfr/'), true);
      assert.equal(urlsOnly.includes('https://source1.test/anime/bleach/bleach-02-vostfr/'), true);
      // Entries that already have lecteurs MUST be excluded
      assert.equal(urlsOnly.includes('https://source1.test/anime/red-river/red-river-01-vostfr/'), false);
      assert.equal(urlsOnly.includes('https://source1.test/anime/red-river/red-river-02-vostfr/'), false);

      // Verify Catalogue lecteursFilter: 'zero' vs 'with_lecteurs'
      const zeroCat = dbMod.queryCatalogue({ mode: 'fiches', mediaType: 'anime', lecteursFilter: 'zero' });
      assert.equal(zeroCat.total, 1);
      assert.equal((zeroCat.items[0] as { url_source: string }).url_source, 'https://source1.test/anime/bleach/bleach-01-vostfr/');

      const equippedCat = dbMod.queryCatalogue({ mode: 'fiches', mediaType: 'anime', lecteursFilter: 'with_lecteurs' });
      assert.equal(equippedCat.total, 2);

      // Verify fetchExistingFilmUrlsWithLecteursInSupabase skips ONLY films that actually have lecteurs
      process.env.SUPABASE_URL = 'https://mock-project.supabase.co';
      process.env.SUPABASE_SERVICE_ROLE_KEY = 'mock-service-role-key';
      const origFetch2 = globalThis.fetch;
      globalThis.fetch = (async (input: string | URL | Request) => {
        const u = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
        if (u.pathname === '/rest/v1/films') {
          return new Response(
            JSON.stringify([
              { id: 1, media_type: 'anime', titre: 'With Player', titre_serie: 'With', code_episode: 'S01E01', url_source: 'https://source1.test/anime/with-player/', lecteurs: [{ id: 10 }] },
              { id: 2, media_type: 'anime', titre: 'Zero Player', titre_serie: 'Zero', code_episode: 'S01E01', url_source: 'https://source1.test/anime/zero-player/', lecteurs: [] },
            ]),
            { status: 200 }
          );
        }
        return new Response('[]', { status: 200 });
      }) as typeof fetch;

      try {
        const supaMod = await import('./supabase.ts');
        const withLecteursSet = await supaMod.fetchExistingFilmUrlsWithLecteursInSupabase([
          'https://source1.test/anime/with-player/',
          'https://source1.test/anime/zero-player/',
        ]);
        assert.equal(withLecteursSet.has('https://source1.test/anime/with-player/'), true);
        assert.equal(withLecteursSet.has('https://source1.test/anime/zero-player/'), false);

        const remoteZero = await supaMod.fetchRemoteZeroLecteurFilms({ mediaType: 'anime', limit: 50 });
        assert.equal(remoteZero.zeroFilms.length, 1);
        assert.equal(remoteZero.zeroFilms[0].url_source, 'https://source1.test/anime/zero-player/');
        assert.equal(remoteZero.withLecteursCount, 1);
      } finally {
        globalThis.fetch = origFetch2;
        delete process.env.SUPABASE_URL;
        delete process.env.SUPABASE_SERVICE_ROLE_KEY;
      }

      // Verify keyset pagination across waves (never repeats still-empty items or equipped items)
      const wave1 = dbMod.getZeroLecteursWaveBatch({ mediaType: 'anime', includeEmptySitemap: true, limit: 1 });
      assert.equal(wave1.items.length, 1);
      assert.equal(wave1.items[0].url, 'https://source1.test/anime/bleach/bleach-01-vostfr/');
      const wave2 = dbMod.getZeroLecteursWaveBatch({
        mediaType: 'anime',
        includeEmptySitemap: true,
        limit: 1,
        afterFilmId: wave1.nextAfterFilmId,
        afterSitemapUrl: wave1.nextAfterSitemapUrl,
      });
      assert.equal(wave2.items.length, 1);
      assert.equal(wave2.items[0].url, 'https://source1.test/anime/bleach/bleach-02-vostfr/');
      const wave3 = dbMod.getZeroLecteursWaveBatch({
        mediaType: 'anime',
        includeEmptySitemap: true,
        limit: 1,
        afterFilmId: wave2.nextAfterFilmId,
        afterSitemapUrl: wave2.nextAfterSitemapUrl,
      });
      assert.equal(wave3.items.length, 0);
      assert.equal(wave3.filmsPhaseDone, true);
      assert.equal(wave3.sitemapPhaseDone, true);

      // Verify multi-wave autoContinue chains waves server-side automatically without looping on stillEmpty
      const origFetch3 = globalThis.fetch;
      globalThis.fetch = (async (input: string | URL | Request) => {
        const u = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (u.includes('bleach-01-vostfr')) {
          return new Response(
            `<html><head><title>Bleach - 01 VOSTFR</title></head><body><iframe src="https://vidmoly.test/embed-bleach01.html"></iframe></body></html>`,
            { status: 200, headers: { 'content-type': 'text/html' } }
          );
        }
        return new Response(`<html><head><title>Bleach - 02 VOSTFR</title></head><body><div>Aucun lecteur</div></body></html>`, {
          status: 200,
          headers: { 'content-type': 'text/html' },
        });
      }) as typeof fetch;

      try {
        const robotsMod = await import('./robots.ts');
        const resScan = await robotsMod.robotManager.runZeroLecteursScan({
          mediaType: 'anime',
          includeEmptySitemap: true,
          checkSupabase: false,
          autoContinue: true,
          waveSize: 1,
          waveCooldownMs: 5,
          concurrency: 1,
          delayMs: 0,
        });
        assert.equal(resScan.wavesCompleted, 2);
        assert.equal(resScan.processed, 2);
        assert.equal(resScan.repaired, 1);
        assert.equal(resScan.stillEmpty, 1);
        assert.equal(resScan.skippedWithLecteurs >= 2, true);
      } finally {
        globalThis.fetch = origFetch3;
      }
    });

    await t.test('media_filter persistence, free-plan clamping, blocked vs empty vs skipped_non_film, and DLE preview', async () => {
      // 1. Force high concurrency directly in SQLite under plan 'free' and verify getAutopilotConfig clamps it
      dbMod.db.prepare(`UPDATE autopilot_config SET power_plan = 'free', concurrency = 15, delay_ms = 250 WHERE id = 1`).run();
      dbMod.invalidateAutopilotConfigCache();
      const clampedCfg = dbMod.getAutopilotConfig();
      assert.equal(clampedCfg.power_plan, 'free');
      assert.ok(clampedCfg.concurrency <= 4, `Expected concurrency <= 4 on free plan, got ${clampedCfg.concurrency}`);

      // 2. Persist media_filter = 'films_only'
      const savedFilmsOnly = dbMod.saveAutopilotConfig({ media_filter: 'films_only' });
      assert.equal(savedFilmsOnly.media_filter, 'films_only');
      dbMod.invalidateAutopilotConfigCache();
      assert.equal(dbMod.getAutopilotConfig().media_filter, 'films_only');

      // 3. Scan statuses: 'blocked' stays retryable & distinct from 'empty'; 'skipped_non_film' is terminal even on lastmod bump
      const blockedUrl = 'https://french-stream.net/13913-blocked-film-2020.html';
      const skippedUrl = 'https://french-stream.net/13906-serie-little-women-saison-1-stream-complet-vf.html';
      dbMod.insertSitemapEntriesBatch([
        { url: blockedUrl, lastmod: '2020-01-01' },
        { url: skippedUrl, lastmod: '2020-01-01' },
      ]);
      dbMod.markSitemapEntryScanned(blockedUrl, 'blocked');
      dbMod.markSitemapEntryScanned(skippedUrl, 'skipped_non_film');

      // Bump lastmod on skippedUrl — must NOT reset to pending
      dbMod.insertSitemapEntriesBatch([{ url: skippedUrl, lastmod: '2026-12-19' }]);
      const skippedRow = dbMod.db
        .prepare(`SELECT scan_status FROM sitemap_entries WHERE url = ?`)
        .get(skippedUrl) as { scan_status: string };
      assert.equal(skippedRow.scan_status, 'skipped_non_film');

      const pendingAfter = dbMod.getPendingUrlsCount();
      const queueRetry = dbMod.getUrlsForExtraction(false, 100, { retryErrorsBeforeIso: '2999-01-01T00:00:00.000Z' });
      const retryUrls = queueRetry.map((q) => q.url);
      assert.equal(retryUrls.includes(blockedUrl), true);
      assert.equal(retryUrls.includes(skippedUrl), false);
      assert.ok(pendingAfter >= 1);

      // Zero-lecteur summary must exclude both 'blocked' and 'skipped_non_film'
      const zeroAll = dbMod.getZeroLecteursSummary({ mediaType: 'all', includeEmptySitemap: true, limit: 50 });
      const zeroUrls = zeroAll.samples.map((s) => s.url_source);
      assert.equal(zeroUrls.includes(blockedUrl), false);
      assert.equal(zeroUrls.includes(skippedUrl), false);

      // 4. extractSingleUrlPreview rejects series page under films_only, resolves DLE film_api.php, and marks anti-bot 403
      const robotsMod = await import('./robots.ts');
      const origFetch4 = globalThis.fetch;
      const seenHeaders: Array<{ url: string; referer: string | null }> = [];
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const u = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        const h = new Headers(init?.headers);
        seenHeaders.push({ url: u, referer: h.get('referer') });

        if (u.includes('13906-serie-little-women')) {
          return new Response(
            `<html><body><div id="seasons"></div><h1 id="s-title">Little Women</h1><script>fetch('/engine/ajax/get_seasons.php?id=13906');</script></body></html>`,
            { status: 200, headers: { 'content-type': 'text/html' } }
          );
        }
        if (u.includes('13912-sexcrimes-1998.html')) {
          return new Response(
            `<html><body>
              <div class="movie-view">
                <h1 id="s-title">Sexcrimes <span class="tag release_date">1998</span></h1>
                <span id="film_quality">HD</span>
                <span id="film_lang">VOSTFR</span>
                <div id="frate-13912"></div>
                <a href="/engine/go.php?id=999">Télécharger en VOSTFR</a>
              </div>
              <div id="player-options" style="display:none;"></div>
            </body></html>`,
            { status: 200, headers: { 'content-type': 'text/html' } }
          );
        }
        if (u.includes('/engine/ajax/film_api.php?id=13912')) {
          return new Response(
            JSON.stringify({
              players: {
                vidzy: { default: 'https://vidzy.org/embed-abc123.html' },
                uqload: { default: 'https://uqload.cx/embed-xyz.html', vfq: 'https://uqload.cx/embed-xyz.html' },
              },
              meta: { tagz: 'f-617' },
              cast: { meta: { tmdb: 617, type: 'movie', release: '1998-03-20' } },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }
        if (u.includes('13913-blocked-film-2020.html')) {
          return new Response('<html><title>Just a moment...</title></html>', { status: 403 });
        }
        return new Response('Not Found', { status: 404 });
      }) as typeof fetch;

      try {
        const seriesRes = await robotsMod.robotManager.extractSingleUrlPreview(
          'https://french-stream.net/13906-serie-little-women-saison-1-stream-complet-vf.html',
          { persist: true, mediaFilter: 'films_only' }
        );
        assert.equal(seriesRes.skippedNonFilm, true);
        assert.equal(seriesRes.saved, false);

        const movieRes = await robotsMod.robotManager.extractSingleUrlPreview(
          'https://french-stream.net/13912-sexcrimes-1998.html',
          { persist: false, mediaFilter: 'films_only' }
        );
        assert.equal(movieRes.saved, true);
        assert.equal(movieRes.result.media_type, 'film');
        assert.equal(movieRes.result.tmdb_id, '617');
        assert.equal(movieRes.result.annee, 1998);
        assert.equal(movieRes.result.lecteurs.length, 2);
        const apiCall = seenHeaders.find((c) => c.url.includes('film_api.php?id=13912'));
        assert.ok(apiCall);
        assert.equal(apiCall.referer, 'https://french-stream.net/13912-sexcrimes-1998.html');

        const blockedRes = await robotsMod.robotManager.extractSingleUrlPreview(
          'https://french-stream.net/13913-blocked-film-2020.html',
          { persist: false, mediaFilter: 'films_only' }
        );
        assert.equal(blockedRes.httpStatus, 403);
        assert.equal(blockedRes.isAntiBotChallenge, true);
        assert.equal(blockedRes.saved, false);
      } finally {
        globalThis.fetch = origFetch4;
        dbMod.saveAutopilotConfig({ media_filter: 'all' });
      }
    });

    dbMod.db.close();
  } finally {
    delete process.env.SQLITE_DB_PATH;
    for (const suffix of ['', '-wal', '-shm']) {
      try {
        fs.unlinkSync(`${tmpDbPath}${suffix}`);
      } catch {
        // Ignore cleanup errors
      }
    }
  }
});

test('deduplicates repeated Madara title segments without corrupting real titles', () => {
  const tr = normalizeMediaMetadata(
    'https://voiranime.cx/anime/tokyo-revengers-4/tokyo-revengers-4-11-vostfr/',
    'Tokyo Revengers 4 - Tokyo Revengers 4 - 11 VOSTFR',
    ''
  );
  assert.equal(tr.titre_serie, 'Tokyo Revengers 4');
  assert.equal(tr.titre, 'Tokyo Revengers 4 - 11 VOSTFR');
  assert.equal(tr.episode, 11);
  assert.equal(tr.code_episode, 'S01E11');

  const apoth = normalizeMediaMetadata(
    'https://voiranime.cx/anime/the-apothecary-diaries-3/the-apothecary-diaries-3-11-vostfr/',
    'Regarder gratuitement The Apothecary Diaries 3 - The Apothecary Diaries 3 11 VOSTFR en HD sur Voiranime',
    ''
  );
  assert.equal(apoth.titre_serie, 'The Apothecary Diaries 3');
  assert.equal(apoth.titre, 'The Apothecary Diaries 3 - 11 VOSTFR');
  assert.equal(apoth.episode, 11);

  const apostrophe = normalizeMediaMetadata(
    'https://voiranime.cx/anime/lattaque/lattaque-05-vf/',
    "L'Attaque - L’Attaque - 05 VF",
    ''
  );
  assert.equal(apostrophe.titre_serie, "L'Attaque");
  assert.equal(apostrophe.episode, 5);

  const mob = normalizeMediaMetadata(
    'https://voiranime.cx/anime/mob-psycho-100/mob-psycho-100-12-vostfr/',
    'Mob Psycho 100 - 12 VOSTFR',
    ''
  );
  assert.equal(mob.titre_serie, 'Mob Psycho 100');
  assert.equal(mob.episode, 12);

  const html = `<!doctype html><html><head>
    <title>Tokyo Revengers 4 - Tokyo Revengers 4 - 11 VOSTFR</title>
  </head><body>
    <h1 id="chapter-heading">Tokyo Revengers 4 - Tokyo Revengers 4 - 11</h1>
    <iframe src="https://vidmoly.test/embed-tr11.html"></iframe>
  </body></html>`;
  const extracted = extractPlayersFromHtml(
    html,
    'https://voiranime.cx/anime/tokyo-revengers-4/tokyo-revengers-4-11-vostfr/'
  );
  assert.equal(extracted.titre_serie, 'Tokyo Revengers 4');
  assert.equal(extracted.episode, 11);

  const returnerCurly = normalizeMediaMetadata(
    'https://voiranime.cx/anime/a-returners-magic-should-be-special-2/a-returners-magic-should-be-special-2-11-vostfr/',
    'A Returner’s Magic Should Be Special 2 - 11 VOSTFR - 11',
    ''
  );
  assert.equal(returnerCurly.titre_serie, "A Returner's Magic Should Be Special 2");
  assert.equal(returnerCurly.titre, "A Returner's Magic Should Be Special 2 - 11 VOSTFR");
  assert.equal(returnerCurly.episode, 11);
  assert.equal(returnerCurly.code_episode, 'S01E11');
});

test('french-stream.net DLE HTML extraction, download exclusion, and newsid resolution', () => {
  assert.equal(extractDleNewsId('https://french-stream.net/13912-sexcrimes-1998.html'), '13912');
  assert.equal(extractDleNewsId('https://french-stream.net/index.php?newsid=15141906'), '15141906');
  assert.equal(
    extractDleNewsId('https://french-stream.net/film-inconnu.html', '<div id="frate-4242"></div>'),
    '4242'
  );
  assert.equal(
    extractDleNewsId('https://french-stream.net/film-inconnu.html', `<button onclick="doRate('plus', '9988')">+</button>`),
    '9988'
  );

  const dleMovieHtml = `<!doctype html><html><head>
    <title>Sexcrimes film streaming complet vf - french-stream.net</title>
  </head><body>
    <div class="movie-view">
      <h1 id="s-title">Sexcrimes <span class="tag release_date">1998</span></h1>
      <span id="film_quality">HD</span>
      <span id="film_lang">VOSTFR</span>
      <div id="frate-13912"></div>
      <div id="player-options" style="display:none;"></div>
      <a href="/engine/go.php?url=abc" class="btn">Télécharger en VOSTFR</a>
      <a href="/engine/download.php?id=13912">Download</a>
      <button data-iframe="https://french-stream.net/engine/go.php?id=55">Télécharger</button>
    </div>
  </body></html>`;

  const extracted = extractPlayersFromHtml(dleMovieHtml, 'https://french-stream.net/13912-sexcrimes-1998.html');
  assert.equal(extracted.media_type, 'film');
  assert.equal(extracted.titre, 'Sexcrimes');
  assert.equal(extracted.annee, 1998);
  assert.equal(extracted.dleNewsId, '13912');
  assert.equal(extracted.dleGlobalQuality, 'HD');
  assert.equal(extracted.dleGlobalLang, 'VOSTFR');
  assert.equal(extracted.dleIsMovieMarker, true);
  assert.equal(extracted.dleIsSeriesMarker, false);
  assert.equal(extracted.lecteurs.length, 0);
  assert.equal(
    extracted.resolveEndpoints.includes('https://french-stream.net/engine/ajax/film_api.php?id=13912'),
    true
  );
});

test('parseDleFilmApiJson normalizes providers, variants, dedupe, quality fallback, and metadata', () => {
  const payload = {
    players: {
      premium: { default: 'https://premium.example/embed/617' },
      vidzy: { default: 'https://vidzy.org/embed-abc123.html' },
      uqload: {
        default: 'https://uqload.cx/embed-dup.html',
        vostfr: 'https://uqload.cx/embed-vostfr.html',
        vfq: 'https://uqload.cx/embed-dup.html',
      },
      dood: { default: 'https://kokoflix.lol/e/dood123' },
      voe: {
        default: 'https://mixdrop.ag/e/mix123',
        vfq: 'https://kokoflix.lol/e/voe456',
      },
      filmoon: {
        default: 'https://trakx.lol/e/fm1',
        vostfr: 'https://filemoon.sx/e/fm2',
      },
      mov: { default: 'https://api.moviez.ac/embed/617' },
    },
    meta: { tagz: 'f-617' },
    cast: { meta: { tmdb: 617, type: 'movie', release: '1998-03-20' } },
  };

  const parsed = parseDleFilmApiJson(payload, { globalLang: 'VF', globalQuality: 'HD' });
  assert.equal(parsed.isNonFilm, false);
  assert.equal(parsed.tmdbId, '617');
  assert.equal(parsed.annee, 1998);
  assert.equal(parsed.metaType, 'movie');
  assert.equal(parsed.metaTagz, 'f-617');

  // uqload default === vfq must be deduplicated -> 10 unique players total
  assert.equal(parsed.lecteurs.length, 10);

  const byUrl = new Map(parsed.lecteurs.map((l) => [l.url_iframe, l]));
  assert.equal(byUrl.get('https://kokoflix.lol/e/dood123')?.fournisseur, 'Dood');
  assert.equal(byUrl.get('https://mixdrop.ag/e/mix123')?.fournisseur, 'Mixdrop');
  assert.equal(byUrl.get('https://kokoflix.lol/e/voe456')?.fournisseur, 'Voe');
  assert.equal(byUrl.get('https://kokoflix.lol/e/voe456')?.nom_serveur, 'Voe · VFQ');
  assert.equal(byUrl.get('https://kokoflix.lol/e/voe456')?.langue, 'VF');
  assert.equal(byUrl.get('https://trakx.lol/e/fm1')?.fournisseur, 'Filmoon');
  assert.equal(byUrl.get('https://filemoon.sx/e/fm2')?.fournisseur, 'Filemoon');
  assert.equal(byUrl.get('https://api.moviez.ac/embed/617')?.fournisseur, 'Mov');
  assert.equal(byUrl.get('https://uqload.cx/embed-vostfr.html')?.langue, 'VOSTFR');
  assert.equal(parsed.lecteurs.every((l) => l.qualite === 'HD'), true);

  // Series detection via tagz 's-' or cast.meta.type !== 'movie'
  const seriesParsed = parseDleFilmApiJson({
    players: {},
    meta: { tagz: 's-1234' },
    cast: { meta: { tmdb: 1234, type: 'tv', release: '2024-01-01' } },
  });
  assert.equal(seriesParsed.isNonFilm, true);
});

test('films_only mode filters non-film URLs and sub-sitemaps while preserving old film lastmod', () => {
  assert.equal(isLikelyNonFilmUrl('https://french-stream.net/13912-sexcrimes-1998.html'), false);
  assert.equal(
    isLikelyNonFilmUrl('https://french-stream.net/13906-serie-little-women-saison-1-stream-complet-vf.html'),
    true
  );
  assert.equal(isLikelyNonFilmUrl('https://french-stream.net/s-tv/13906-little-women.html'), true);

  const entries = [
    { url: 'https://french-stream.net/13912-sexcrimes-1998.html', lastmod: '1998-03-20' },
    { url: 'https://french-stream.net/13906-serie-little-women-saison-1-stream-complet-vf.html', lastmod: '2026-12-10' },
  ];
  const filtered = filterSitemapEntries(entries, { mediaFilter: 'films_only' });
  assert.deepEqual(
    filtered.map((e) => e.url),
    ['https://french-stream.net/13912-sexcrimes-1998.html']
  );

  const withMovieSitemap = prioritizeAndFilterSubSitemaps(
    [
      'https://french-stream.net/movies-sitemap1.xml',
      'https://french-stream.net/episodes-sitemap1.xml',
      'https://french-stream.net/sitemap-1.xml',
    ],
    { mediaFilter: 'films_only' }
  );
  assert.deepEqual(withMovieSitemap, ['https://french-stream.net/movies-sitemap1.xml']);

  const withGenericSitemap = prioritizeAndFilterSubSitemaps(
    [
      'https://french-stream.net/episodes-sitemap1.xml',
      'https://french-stream.net/sitemap-1.xml',
    ],
    { mediaFilter: 'films_only' }
  );
  assert.deepEqual(withGenericSitemap, ['https://french-stream.net/sitemap-1.xml']);
});

test('httpClient cookie jar bounds memory and isolates SOURCE_COOKIE per domain', async () => {
  const jar = new BoundedCookieJar(2, 2);
  jar.setCookie('session=abc; Path=/; Max-Age=3600', 'https://french-stream.net/13912-sexcrimes-1998.html');
  jar.setCookie('theme=dark; Path=/', 'https://french-stream.net/index.php');
  jar.setCookie('extra=1; Path=/', 'https://french-stream.net/other'); // Evicts oldest cookie 'session'
  assert.equal(jar.getCookieString('https://french-stream.net/engine/ajax/film_api.php'), 'theme=dark; extra=1');
  assert.equal(jar.getCookieString('https://voiranime.cx/'), '');

  // Domain eviction when > maxDomains
  jar.setCookie('a=1', 'https://site-b.example/');
  jar.setCookie('c=3', 'https://site-c.example/');
  assert.equal(jar.getDomainCount(), 2);
  assert.equal(jar.getCookieString('https://french-stream.net/'), '');

  // Expired cookie removed
  jar.setCookie('old=1; Expires=Thu, 01 Jan 1970 00:00:00 GMT', 'https://site-c.example/');
  assert.equal(jar.getCookieString('https://site-c.example/'), 'c=3');

  // JSON per-domain SOURCE_COOKIE isolation
  const jsonEnv = JSON.stringify({
    'french-stream.net': 'cf_clearance=fs_token',
    'voiranime.cx': 'cf_clearance=va_token',
  });
  assert.equal(
    getSourceCookieForUrl('https://french-stream.net/13912-sexcrimes-1998.html', { sourceCookieEnv: jsonEnv }),
    'cf_clearance=fs_token'
  );
  assert.equal(
    getSourceCookieForUrl('https://voiranime.cx/anime/frieren/', { sourceCookieEnv: jsonEnv }),
    'cf_clearance=va_token'
  );
  assert.equal(
    getSourceCookieForUrl('https://third-party-embed.example/e/1', { sourceCookieEnv: jsonEnv }),
    ''
  );

  // Raw string fallback scoped to SOURCE_BASE_URL
  assert.equal(
    getSourceCookieForUrl('https://french-stream.net/13912.html', {
      sourceCookieEnv: 'legacy=1',
      sourceBaseUrlEnv: 'https://french-stream.net',
    }),
    'legacy=1'
  );
  assert.equal(
    getSourceCookieForUrl('https://other-host.example/embed', {
      sourceCookieEnv: 'legacy=1',
      sourceBaseUrlEnv: 'https://french-stream.net',
    }),
    ''
  );

  assert.equal(mergeCookieHeaders('a=1; b=2', 'b=9; c=3'), 'a=1; b=9; c=3');

  // sourceFetch test fallback + cookie jar roundtrip + no cookie leak on useSourceCookie: false
  const origFetch = globalThis.fetch;
  const origSourceCookie = process.env.SOURCE_COOKIE;
  process.env.SOURCE_COOKIE = jsonEnv;
  const recorded: Array<{ url: string; cookie: string | null; referer: string | null }> = [];
  const localJar = new BoundedCookieJar();

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const u = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const h = new Headers(init?.headers);
    recorded.push({ url: u, cookie: h.get('cookie'), referer: h.get('referer') });
    if (u.includes('/page')) {
      return new Response('ok', {
        status: 200,
        headers: { 'set-cookie': 'PHPSESSID=test123; Path=/' },
      });
    }
    return new Response('ok', { status: 200 });
  }) as typeof fetch;

  try {
    const r1 = await sourceFetch('https://french-stream.net/page', { cookieJar: localJar });
    assert.equal(r1.usedImpit, false);
    await sourceFetch('https://french-stream.net/engine/ajax/film_api.php?id=1', {
      referer: 'https://french-stream.net/page',
      cookieJar: localJar,
    });
    await sourceFetch('https://embed-host.example/e/1', {
      useSourceCookie: false,
      cookieJar: localJar,
    });

    assert.equal(recorded[0].cookie, 'cf_clearance=fs_token');
    assert.equal(recorded[1].cookie, 'cf_clearance=fs_token; PHPSESSID=test123');
    assert.equal(recorded[1].referer, 'https://french-stream.net/page');
    assert.equal(recorded[2].cookie, null);
  } finally {
    globalThis.fetch = origFetch;
    if (origSourceCookie === undefined) delete process.env.SOURCE_COOKIE;
    else process.env.SOURCE_COOKIE = origSourceCookie;
  }
});
