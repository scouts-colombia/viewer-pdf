import assert from 'node:assert/strict';
import test from 'node:test';
import { parseContentRange, prepararCargaPdf, RANGE_CHUNK_SIZE } from '../src/range-transport.ts';

class FakeRangeTransport {
  length: number;
  initialData: Uint8Array | null;
  progressiveDone: boolean;
  received: Array<{ begin: number; len: number }> = [];
  requestDataRange: (begin: number, end: number) => void = () => {};

  constructor(length: number, initialData: Uint8Array | null, progressiveDone = false) {
    this.length = length;
    this.initialData = initialData;
    this.progressiveDone = progressiveDone;
  }

  onDataRange(begin: number, chunk: Uint8Array) {
    this.received.push({ begin, len: chunk.byteLength });
  }
}

test('parseContentRange valida rangos válidos y rechaza los mal formados', () => {
  assert.deepEqual(parseContentRange('bytes 0-262143/11852027'), {
    start: 0,
    end: 262143,
    total: 11852027,
  });
  assert.equal(parseContentRange('bytes */1000'), null);
  assert.equal(parseContentRange('bytes 100-50/1000'), null);
  assert.equal(parseContentRange(null), null);
});

test('archivo que cabe en el primer bloque 206 devuelve data sin nuevas peticiones', async () => {
  const bytes = new Uint8Array(1024).fill(7);
  const calls: Array<string | null> = [];
  const fakeFetch = async (_url: string, init?: RequestInit) => {
    calls.push((init?.headers as Record<string, string>)?.Range ?? null);
    return new Response(bytes, {
      status: 206,
      headers: { 'Content-Range': `bytes 0-${bytes.length - 1}/${bytes.length}` },
    });
  };

  const res = await prepararCargaPdf(
    'https://cdnscout.org/pequeno.pdf',
    FakeRangeTransport as never,
    new AbortController().signal,
    fakeFetch,
  );
  assert.equal(res.kind, 'data');
  if (res.kind === 'data') assert.equal(res.data.byteLength, 1024);
  assert.deepEqual(calls, [`bytes=0-${RANGE_CHUNK_SIZE - 1}`]);
});

test('servidor sin Range (200 OK) devuelve data completo sin reintentar', async () => {
  const bytes = new Uint8Array(512).fill(3);
  const fakeFetch = async () => new Response(bytes, { status: 200 });

  const res = await prepararCargaPdf(
    'https://cdnscout.org/sin-range.pdf',
    FakeRangeTransport as never,
    new AbortController().signal,
    fakeFetch,
  );
  assert.equal(res.kind, 'data');
  if (res.kind === 'data') assert.equal(res.data.byteLength, 512);
});

test('PDF grande pre-descarga cabeza y cola XRef y responde desde memoria sin duplicar peticiones', async () => {
  const total = 5_000_000;
  const calls: string[] = [];
  const fakeFetch = async (_url: string, init?: RequestInit) => {
    const range = (init?.headers as Record<string, string>).Range;
    calls.push(range);
    const m = /^bytes=(\d+)-(\d+)$/.exec(range)!;
    const start = Number(m[1]);
    const end = Number(m[2]);
    const buf = new Uint8Array(end - start + 1).fill(1);
    return new Response(buf, {
      status: 206,
      headers: { 'Content-Range': `bytes ${start}-${end}/${total}` },
    });
  };

  const res = await prepararCargaPdf(
    'https://cdnscout.org/grande.pdf',
    FakeRangeTransport as never,
    new AbortController().signal,
    fakeFetch,
  );
  assert.equal(res.kind, 'range');
  assert.deepEqual(calls, [
    `bytes=0-${RANGE_CHUNK_SIZE - 1}`,
    `bytes=${total - RANGE_CHUNK_SIZE}-${total - 1}`,
  ]);

  if (res.kind === 'range') {
    const tr = res.transport as unknown as FakeRangeTransport;
    // Pedir la cola XRef no dispara una nueva petición HTTP.
    tr.requestDataRange(total - 65536, total);
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(calls.length, 2);
    assert.deepEqual(tr.received, [{ begin: total - 65536, len: 65536 }]);

    // Pedir un bloque intermedio sí hace Range bajo demanda.
    tr.requestDataRange(2_000_000, 3_048_576);
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(calls.length, 3);
    assert.equal(calls[2], 'bytes=2000000-3048575');
  }
});
