import { readFileSync, mkdirSync, cpSync, writeFileSync, existsSync, rmSync, mkdtempSync } from 'node:fs';
import { resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import test from 'node:test';
import { copyPdfjsAssets } from '../packages/visor-pdf/scripts/copy-assets.mjs';

function makeTempRoot() {
  const base = resolve(process.env.TEMP ?? process.env.TMP ?? '/tmp');
  const parent = process.platform === 'win32' && existsSync('D:/tmp') ? 'D:/tmp' : base;
  return mkdtempSync(resolve(parent, 'visor-assets-test-'));
}

test('copia la versión instalada y conserva las versiones y rutas anteriores', () => {
  const root = makeTempRoot();
  try {
    mkdirSync(resolve(root, 'scripts'), { recursive: true });
    mkdirSync(resolve(root, 'packages/visor-pdf/scripts'), { recursive: true });
    cpSync(
      new URL('../scripts/copy-pdfjs-assets.mjs', import.meta.url),
      resolve(root, 'scripts/copy-pdfjs-assets.mjs'),
    );
    cpSync(
      new URL('../packages/visor-pdf/scripts/copy-assets.mjs', import.meta.url),
      resolve(root, 'packages/visor-pdf/scripts/copy-assets.mjs'),
    );
    const pkg = resolve(root, 'node_modules/pdfjs-dist');
    mkdirSync(pkg, { recursive: true });
    writeFileSync(resolve(pkg, 'package.json'), JSON.stringify({ version: '6.5.438' }));
    for (const name of ['build', 'cmaps', 'wasm', 'standard_fonts']) mkdirSync(resolve(pkg, name));
    writeFileSync(resolve(pkg, 'build/pdf.worker.min.mjs'), 'worker nuevo');
    for (const name of ['cmaps', 'wasm', 'standard_fonts']) writeFileSync(resolve(pkg, name, 'recurso'), name);
    mkdirSync(resolve(root, 'public/pdfjs/5.7.284'), { recursive: true });
    writeFileSync(resolve(root, 'public/pdfjs/pdf.worker.min.mjs'), 'worker anterior');
    writeFileSync(
      resolve(root, 'public/_headers'),
      '/pdfjs/5.7.284/*\n  Cache-Control: public, max-age=31536000, immutable\n',
    );
    execFileSync(process.execPath, [resolve(root, 'scripts/copy-pdfjs-assets.mjs')]);
    assert.equal(existsSync(resolve(root, 'public/pdfjs/5.7.284')), true);
    assert.equal(readFileSync(resolve(root, 'public/pdfjs/pdf.worker.min.mjs'), 'utf8'), 'worker anterior');
    assert.equal(readFileSync(resolve(root, 'public/pdfjs/6.5.438/pdf.worker.min.mjs'), 'utf8'), 'worker nuevo');
    for (const name of ['cmaps', 'wasm', 'standard_fonts']) {
      assert.equal(readFileSync(resolve(root, 'public/pdfjs/6.5.438', name, 'recurso'), 'utf8'), name);
    }
    assert.match(readFileSync(resolve(root, 'public/_headers'), 'utf8'), /^\/pdfjs\/6\.5\.438\/\*/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('copyPdfjsAssets falla de forma explícita si falta algún recurso requerido', () => {
  const root = makeTempRoot();
  try {
    const pkg = resolve(root, 'fake-pdfjs');
    mkdirSync(resolve(pkg, 'build'), { recursive: true });
    writeFileSync(resolve(pkg, 'package.json'), JSON.stringify({ version: '6.5.438' }));
    writeFileSync(resolve(pkg, 'build/pdf.worker.min.mjs'), 'worker');
    // Falta cmaps, standard_fonts y wasm
    assert.throws(
      () => copyPdfjsAssets({ destBaseDir: resolve(root, 'out'), pdfjsDir: pkg, logger: null }),
      /Falta recurso requerido/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
