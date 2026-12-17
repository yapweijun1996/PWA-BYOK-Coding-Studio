import type { Op } from '../vfs/workspace';

export const PREVIEW_SAMPLE_ID = 'byok-agent-preview-sample';

export function previewSampleFiles(): Op[] {
  const encoder = new TextEncoder();
  return [
    {
      type: 'put', path: 'index.html', bytes: encoder.encode(`<!doctype html>
<html lang="en">
<head>
  <title>Field Notes</title>
  <link rel="stylesheet" href="styles/site.css">
</head>
<body>
  <main>
    <p class="eyebrow">FIELD NOTES / 01</p>
    <h1>Make room for curiosity.</h1>
    <p>A small collection of ideas from the trail. Edit this page in Coding Studio and save to see the next revision here.</p>
  </main>
</body>
</html>
`),
    },
    {
      type: 'put', path: 'styles/site.css', bytes: encoder.encode(`:root {
  color: #1e2934;
  background: #eeeadc;
  font: 16px/1.55 system-ui, sans-serif;
}

body { margin: 0; }

main {
  margin: 6vw auto;
  padding: clamp(1.5rem, 8vw, 5rem);
  max-width: 40rem;
  background: linear-gradient(145deg, #f8f4e6 40%, #e4ebd3);
  border: 1px solid #c5c9af;
}

.eyebrow { color: #405943; font-size: .78rem; font-weight: 700; letter-spacing: .16em; }
h1 { font: 700 clamp(2.6rem, 8vw, 5rem)/1 Georgia, serif; margin: .45em 0; }
main > p:last-child { max-width: 32ch; }

@media (max-width: 540px) {
  main { margin: 0; min-height: 75vh; border: 0; }
}
`),
    },
  ];
}
