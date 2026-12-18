import assert from 'node:assert/strict';
import test from 'node:test';
import { validatePdfUrl } from '../packages/visor-pdf/src/security.ts';

test('acepta solo https://cdnscout.org y subdominios en producción', () => {
  assert.equal(validatePdfUrl('https://cdnscout.org/doc.pdf')?.hostname, 'cdnscout.org');
  assert.equal(validatePdfUrl('https://biblioteca.cdnscout.org/doc.pdf')?.hostname, 'biblioteca.cdnscout.org');
  assert.equal(validatePdfUrl('http://cdnscout.org/doc.pdf'), null);
  assert.equal(validatePdfUrl('https://evil.example/doc.pdf'), null);
  assert.equal(validatePdfUrl('javascript:alert(1)'), null);
  assert.equal(validatePdfUrl('data:application/pdf;base64,AAA'), null);
});

test('localhost solo se permite cuando allowLocalhost es true', () => {
  assert.equal(validatePdfUrl('http://localhost:4321/doc.pdf'), null);
  assert.equal(
    validatePdfUrl('http://localhost:4321/doc.pdf', { allowLocalhost: true })?.hostname,
    'localhost',
  );
});
