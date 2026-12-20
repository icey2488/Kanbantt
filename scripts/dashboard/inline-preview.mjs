// Fold the built preview's script and stylesheet into its HTML so the result
// is a single self-contained file (no external requests at all).
import { readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const dir = process.argv[2] || 'dist-dashboard-preview';
const htmlPath = join(dir, 'dashboard-preview.html');
let html = readFileSync(htmlPath, 'utf8');
html = html.replace(/<script type="module" crossorigin src="([^"]+)"><\/script>/g, (_, src) => {
  const js = readFileSync(join(dir, src), 'utf8').replace(/<\/script/gi, '<\\/script');
  return `<script type="module">${js}</script>`;
});
html = html.replace(/<link rel="stylesheet" crossorigin href="([^"]+)">/g, (_, href) => `<style>${readFileSync(join(dir, href), 'utf8')}</style>`);
if (/src="\/assets|href="\/assets/.test(html)) throw new Error('an asset was left external');
writeFileSync(join(dir, 'dashboard-preview.single.html'), html);
console.log(`wrote ${join(dir, 'dashboard-preview.single.html')} (${html.length} bytes); assets folded: ${readdirSync(join(dir, 'assets')).length}`);
