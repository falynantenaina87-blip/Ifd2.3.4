export interface DemoFixture {
  url: string;
  label: string;
  html: string;
}

export const DEMO_FIXTURES: DemoFixture[] = [
  {
    url: 'demo://film-sample',
    label: 'Film · Dune: Deuxième Partie (2024)',
    html: `<!doctype html>
<html>
  <head>
    <title>Dune Deuxième Partie (2024) - Streaming VF / VOSTFR</title>
    <meta property="og:title" content="Dune: Deuxième Partie (2024)" />
    <meta name="description" content="Film science-fiction 2024 tmdb_id=693134" />
  </head>
  <body>
    <h1>Dune: Deuxième Partie (2024)</h1>
    <div class="player-wrap" data-lang="VF" data-quality="1080p">
      <iframe src="https://vidmoly.example/embed-dune2-vf.html" title="Lecteur 1 · Vidmoly"></iframe>
    </div>
    <noscript>
      <iframe src="https://uqload.example/embed-dune2-hd.html" title="Lecteur 2 · Uqload"></iframe>
    </noscript>
    <div class="player-tabs">
      <button class="player-option" data-iframe="https://filemoon.example/e/dune2-vostfr" data-lang="VOSTFR" data-quality="1080p">Filemoon VOSTFR</button>
      <button class="player-option" data-embed="https://voe.example/e/dune2-4k" data-lang="MULTI" data-quality="4K">Voe 4K MULTI</button>
    </div>
  </body>
</html>`,
  },
  {
    url: 'demo://serie-sample',
    label: 'Série · The Last of Us S01E03',
    html: `<!doctype html>
<html>
  <head>
    <title>The Last of Us Saison 1 Episode 3 (2023)</title>
    <meta property="og:title" content="The Last of Us S01E03" />
    <meta name="description" content="Série dramatique tmdb_id=100088" />
  </head>
  <body>
    <h1>The Last of Us - Saison 1 Episode 3</h1>
    <script>
      var thisChapterSources = [
        { server: "Sibnet VF", lang: "VF", quality: "1080p", url: "https://video.sibnet.example/shell.php?videoid=88301" },
        { server: "Sendvid VOSTFR", lang: "VOSTFR", quality: "720p", url: "https://sendvid.example/embed/tlou-s01e03" }
      ];
    </script>
  </body>
</html>`,
  },
  {
    url: 'demo://anime-sample',
    label: 'Animé · Solo Leveling S02E05',
    html: `<!doctype html>
<html>
  <head>
    <title>Solo Leveling Saison 2 Episode 5 VOSTFR - Anime</title>
    <meta property="og:title" content="Solo Leveling S02E05" />
    <meta name="description" content="Anime action fantastique 2025 tmdb_id=127532" />
  </head>
  <body>
    <h1>Solo Leveling - Saison 2 Episode 5</h1>
    <iframe data-lazy-src="https://luluvdo.example/e/solo-s02e05-vostfr" data-lang="VOSTFR" data-quality="1080p" title="Luluvdo VOSTFR"></iframe>
    <iframe data-src="https://mixdrop.example/e/solo-s02e05-vf" data-lang="VF" data-quality="720p" title="Mixdrop VF"></iframe>
  </body>
</html>`,
  },
];

export function getDemoHtmlByUrl(url: string): string | null {
  const found = DEMO_FIXTURES.find((f) => f.url === url.trim());
  return found ? found.html : null;
}
