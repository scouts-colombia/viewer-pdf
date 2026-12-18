import { cpSync, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';

const REQUIRED_ENTRIES = [
  { src: 'build/pdf.worker.min.mjs', dst: 'pdf.worker.min.mjs', type: 'file' },
  { src: 'cmaps', dst: 'cmaps', type: 'dir' },
  { src: 'standard_fonts', dst: 'standard_fonts', type: 'dir' },
  { src: 'wasm', dst: 'wasm', type: 'dir' },
];

/**
 * Resuelve el directorio raíz instalado de `pdfjs-dist` usando el grafo del paquete
 * `@scouts-colombia/visor-pdf` (o un `pdfjsDir` explícito para pruebas).
 */
export function resolvePdfjsPackageDir(pdfjsDir) {
  if (pdfjsDir) return resolve(pdfjsDir);
  const require = createRequire(import.meta.url);
  const pkgJsonPath = require.resolve('pdfjs-dist/package.json');
  return dirname(pkgJsonPath);
}

/**
 * Copia worker, cmaps, standard_fonts y wasm de `pdfjs-dist` a `<destBaseDir>/<version>/`.
 * Falla de forma explícita si falta cualquier archivo o carpeta requerida.
 * No borra versiones anteriores en `<destBaseDir>` para no romper pestañas ya abiertas.
 */
export function copyPdfjsAssets({ destBaseDir, pdfjsDir, logger = console.log } = {}) {
  if (!destBaseDir) {
    throw new Error('[visor-pdf] copyPdfjsAssets requiere `destBaseDir`.');
  }

  const pkgDir = resolvePdfjsPackageDir(pdfjsDir);
  const pkgJsonPath = resolve(pkgDir, 'package.json');
  if (!existsSync(pkgJsonPath)) {
    throw new Error(`[visor-pdf] No se encontró pdfjs-dist/package.json en ${pkgJsonPath}`);
  }

  const { version } = JSON.parse(readFileSync(pkgJsonPath, 'utf8'));
  if (!version || typeof version !== 'string') {
    throw new Error(`[visor-pdf] Versión inválida en ${pkgJsonPath}`);
  }

  const targetDir = resolve(destBaseDir, version);
  mkdirSync(targetDir, { recursive: true });

  for (const entry of REQUIRED_ENTRIES) {
    const srcPath = resolve(pkgDir, entry.src);
    if (!existsSync(srcPath)) {
      throw new Error(`[visor-pdf] Falta recurso requerido de pdfjs-dist (${version}): ${srcPath}`);
    }
    const st = statSync(srcPath);
    if (entry.type === 'file' && !st.isFile()) {
      throw new Error(`[visor-pdf] Se esperaba archivo en ${srcPath}`);
    }
    if (entry.type === 'dir' && !st.isDirectory()) {
      throw new Error(`[visor-pdf] Se esperaba directorio en ${srcPath}`);
    }

    const dstPath = resolve(targetDir, entry.dst);
    cpSync(srcPath, dstPath, { recursive: true, force: true });
  }

  if (logger) {
    logger(`[visor-pdf] Copiados recursos de pdfjs-dist ${version} → ${targetDir}`);
  }

  return { version, targetDir, pkgDir };
}
