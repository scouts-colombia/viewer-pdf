import assert from 'node:assert/strict';
import test from 'node:test';
import { computeCanvasBackingSize, isPageInViewport } from '../packages/visor-pdf/src/viewport.ts';

test('la página debe cruzar el viewport, aunque el documento sea más alto', () => {
  assert.equal(isPageInViewport({ top: 2400, bottom: 3600 }, 800), false);
  assert.equal(isPageInViewport({ top: -1200, bottom: 0 }, 800), false);
  assert.equal(isPageInViewport({ top: 800, bottom: 2000 }, 800), false);
  assert.equal(isPageInViewport({ top: 100, bottom: 700 }, 800), true);
  assert.equal(isPageInViewport({ top: -1000, bottom: 100 }, 800), true);
  assert.equal(isPageInViewport({ top: 700, bottom: 1900 }, 800), true);
  assert.equal(isPageInViewport({ top: -200, bottom: 1000 }, 800), true);
});

test('computeCanvasBackingSize acota el área de píxeles en dispositivos con DPR alto', () => {
  // Página de 1000x1400 con DPR 3 sería 3000x4200 = 12.6 MP; con límite 6.55 MP debe bajar DPR.
  const capped = computeCanvasBackingSize(1000, 1400, 3, 2560 * 2560);
  assert.equal(capped.cssWidth, 1000);
  assert.equal(capped.cssHeight, 1400);
  assert.ok(capped.width * capped.height <= 2560 * 2560);
  assert.ok(capped.effectiveDpr < 3 && capped.effectiveDpr > 1.5);

  // Dentro del presupuesto conserva DPR completo.
  const normal = computeCanvasBackingSize(800, 1000, 2, 4096 * 4096);
  assert.equal(normal.width, 1600);
  assert.equal(normal.height, 2000);
  assert.equal(normal.effectiveDpr, 2);
});
