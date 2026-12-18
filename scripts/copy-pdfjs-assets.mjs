import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { copyPdfjsAssets } from '../packages/visor-pdf/scripts/copy-assets.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = resolve(__dirname, '..');
const localPdfjs = resolve(root, 'node_modules/pdfjs-dist');
const { version } = copyPdfjsAssets({
  destBaseDir: resolve(root, 'public/pdfjs'),
  pdfjsDir: existsSync(resolve(localPdfjs, 'package.json')) ? localPdfjs : undefined,
  logger: (msg) => console.log(msg),
});

// Regla literal: /pdfjs/:version/* también haría inmutables las rutas antiguas
// /pdfjs/cmaps/*, /pdfjs/wasm/* y /pdfjs/standard_fonts/*.
const headersPath = resolve(root, 'public/_headers');
if (existsSync(headersPath)) {
  const headers = readFileSync(headersPath, 'utf8');
  writeFileSync(headersPath, headers.replace(/^\/pdfjs\/\d[^/]*\/\*$/m, `/pdfjs/${version}/*`));
}
