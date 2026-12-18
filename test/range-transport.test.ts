import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_RANGE_CHUNK_SIZE,
  DIRECT_FETCH_MAX_BYTES,
  parseContentRange,
  prepararCargaPdf,
  shouldUseDirectFetch,
  TARGETED_RANGE_CHUNK_SIZE,
} from '../packages/visor-pdf/src/range-transport.ts';

class FakeRangeTransport {
  length: number;
  initialData: Uint8Array | null;
  progressiveDone: boolean;
  received: Array<{ begin: number; bytes: Uint8Array }> = [];
  requestDataRange: (begin: number, end: number) => void = () => {};

  constructor(length: number, initialData: Uint8Array | null, progressiveDone = false) {
    this.length = length;
    this.initialData = initialData;
    this.progressiveDone = progressiveDone;
  }

  onDataRange(begin: number, chunk: Uint8Array) {
    this.received.push({ begin, bytes: chunk });
  }
}

function makeFakePdf(total: number): Uint8Array {
  const buf = new Uint8Array(total);
  for (let i = 0; i < total; i++) buf[i] = i % 251;
  return buf;
}

test('parseContentRange valida rangos válidos y rechaza los mal formados', () => {
  assert.deepEqual(parseContentRange('bytes 0-262143/11852027'), {
    start: 0,
    end: 262143,
    total: 11852027,
  });
  assert.equal(parseContentRange('bytes */1000'), null);
  assert.equal(parseContentRange('bytes 0-99/*'), null);
  assert.equal(parseContentRange('bytes 100-50/1000'), null);
  assert.equal(parseContentRange(null), null);
});

test('archivo que cabe en el primer bloque 206 devuelve data sin nuevas peticiones', async () => {
  const bytes = makeFakePdf(1024);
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
  assert.deepEqual(calls, [`bytes=0-${DEFAULT_RANGE_CHUNK_SIZE - 1}`]);
});

test('servidor sin Range (200 OK) devuelve data completo sin reintentar', async () => {
  const bytes = makeFakePdf(512);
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

test('cola pre-descargada queda alineada a múltiplos de chunkSize y cubre el rango alineado de PDF.js', async () => {
  // Tamaño real de DEX_003 reportado en review (3 539 583 B).
  const total = 3_539_583;
  const full = makeFakePdf(total);
  const calls: string[] = [];
  const fakeFetch = async (_url: string, init?: RequestInit) => {
    const range = (init?.headers as Record<string, string>).Range;
    calls.push(range);
    const m = /^bytes=(\d+)-(\d+)$/.exec(range)!;
    const start = Number(m[1]);
    const end = Math.min(Number(m[2]), total - 1);
    return new Response(full.subarray(start, end + 1), {
      status: 206,
      headers: { 'Content-Range': `bytes ${start}-${end}/${total}` },
    });
  };

  const res = await prepararCargaPdf(
    'https://cdnscout.org/dex.pdf',
    FakeRangeTransport as never,
    new AbortController().signal,
    fakeFetch,
    { chunkSize: DEFAULT_RANGE_CHUNK_SIZE, retryBaseMs: 0 },
  );
  assert.equal(res.kind, 'range');
  // floor((3539583 - 1048576) / 1048576) * 1048576 = 2 * 1048576 = 2097152
  assert.deepEqual(calls, [
    'bytes=0-1048575',
    `bytes=2097152-${total - 1}`,
  ]);

  if (res.kind === 'range') {
    const tr = res.transport as unknown as FakeRangeTransport;
    // Bloque 2 alineado de PDF.js ([2097152, 3145728)): sale directo de la cola sin otra petición.
    tr.requestDataRange(2_097_152, 3_145_728);
    // Bloque 3 alineado de PDF.js ([3145728, total)): también sale de la cola.
    tr.requestDataRange(3_145_728, total);
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(calls.length, 2);
    assert.equal(tr.received.length, 2);
    assert.deepEqual(tr.received[0].bytes, full.subarray(2_097_152, 3_145_728));
    assert.deepEqual(tr.received[1].bytes, full.subarray(3_145_728, total));
  }
});

test('solapamiento parcial reutiliza los bytes existentes y pide solo el hueco faltante', async () => {
  const total = 3_539_583;
  const full = makeFakePdf(total);
  const calls: string[] = [];
  const fakeFetch = async (_url: string, init?: RequestInit) => {
    const range = (init?.headers as Record<string, string>).Range;
    calls.push(range);
    const m = /^bytes=(\d+)-(\d+)$/.exec(range)!;
    const start = Number(m[1]);
    const end = Math.min(Number(m[2]), total - 1);
    return new Response(full.subarray(start, end + 1), {
      status: 206,
      headers: { 'Content-Range': `bytes ${start}-${end}/${total}` },
    });
  };

  const res = await prepararCargaPdf(
    'https://cdnscout.org/solapado.pdf',
    FakeRangeTransport as never,
    new AbortController().signal,
    fakeFetch,
    { chunkSize: DEFAULT_RANGE_CHUNK_SIZE, retryBaseMs: 0 },
  );
  assert.equal(res.kind, 'range');
  if (res.kind === 'range') {
    const tr = res.transport as unknown as FakeRangeTransport;
    // Pide [1_500_000, 2_200_000): cruza el inicio de tail (2_097_152).
    tr.requestDataRange(1_500_000, 2_200_000);
    await new Promise((r) => setTimeout(r, 15));
    // Solo debe haber pedido el hueco exacto [1500000, 2097151] y reutilizar la cola.
    assert.equal(calls.length, 3);
    assert.equal(calls[2], 'bytes=1500000-2097151');
    assert.equal(tr.received.length, 1);
    assert.deepEqual(tr.received[0].bytes, full.subarray(1_500_000, 2_200_000));
  }
});

test('primer bloque 206 más corto que chunkSize se completa sin corromper al transferir buffers', async () => {
  const total = 2_500_000;
  const full = makeFakePdf(total);
  const calls: string[] = [];
  const fakeFetch = async (_url: string, init?: RequestInit) => {
    const range = (init?.headers as Record<string, string>).Range;
    calls.push(range);
    const m = /^bytes=(\d+)-(\d+)$/.exec(range)!;
    const start = Number(m[1]);
    // Simula servidor que recorta la primera petición a 64 KiB (permitido por RFC 9110).
    const end = start === 0 ? 65_535 : Math.min(Number(m[2]), total - 1);
    return new Response(full.subarray(start, end + 1), {
      status: 206,
      headers: { 'Content-Range': `bytes ${start}-${end}/${total}` },
    });
  };

  const res = await prepararCargaPdf(
    'https://cdnscout.org/corto206.pdf',
    FakeRangeTransport as never,
    new AbortController().signal,
    fakeFetch,
    { chunkSize: DEFAULT_RANGE_CHUNK_SIZE, retryBaseMs: 0 },
  );
  assert.equal(res.kind, 'range');
  if (res.kind === 'range') {
    const tr = res.transport as unknown as FakeRangeTransport;
    // Como el primer bloque fue más corto que chunkSize, initialData debe ser null.
    assert.equal(tr.initialData, null);
    tr.requestDataRange(0, DEFAULT_RANGE_CHUNK_SIZE);
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(tr.received.length, 1);
    assert.deepEqual(tr.received[0].bytes, full.subarray(0, DEFAULT_RANGE_CHUNK_SIZE));
  }
});

test('transferir (detach) el buffer entregado a onDataRange no corrompe lecturas posteriores de la cola', async () => {
  const total = 3_539_583;
  const full = makeFakePdf(total);
  const fakeFetch = async (_url: string, init?: RequestInit) => {
    const range = (init?.headers as Record<string, string>).Range;
    const m = /^bytes=(\d+)-(\d+)$/.exec(range)!;
    const start = Number(m[1]);
    const end = Math.min(Number(m[2]), total - 1);
    return new Response(full.subarray(start, end + 1), {
      status: 206,
      headers: { 'Content-Range': `bytes ${start}-${end}/${total}` },
    });
  };

  const res = await prepararCargaPdf(
    'https://cdnscout.org/detach.pdf',
    FakeRangeTransport as never,
    new AbortController().signal,
    fakeFetch,
    { chunkSize: DEFAULT_RANGE_CHUNK_SIZE, retryBaseMs: 0 },
  );
  assert.equal(res.kind, 'range');
  if (res.kind === 'range') {
    const tr = res.transport as unknown as FakeRangeTransport;
    tr.requestDataRange(2_097_152, 3_145_728);
    await new Promise((r) => setTimeout(r, 15));
    // Simula el detach que hace PDF.js al transferir el ArrayBuffer al worker.
    structuredClone(tr.received[0].bytes, { transfer: [tr.received[0].bytes.buffer] });
    assert.equal(tr.received[0].bytes.byteLength, 0);

    // La segunda lectura sobre la cola sigue íntegra.
    tr.requestDataRange(3_145_728, total);
    await new Promise((r) => setTimeout(r, 15));
    assert.deepEqual(tr.received[1].bytes, full.subarray(3_145_728, total));
  }
});

test('cita ?page=N usa bloques de 256 KiB', async () => {
  const total = 2_000_000;
  const full = makeFakePdf(total);
  const calls: string[] = [];
  const fakeFetch = async (_url: string, init?: RequestInit) => {
    const range = (init?.headers as Record<string, string>).Range;
    calls.push(range);
    const m = /^bytes=(\d+)-(\d+)$/.exec(range)!;
    const start = Number(m[1]);
    const end = Math.min(Number(m[2]), total - 1);
    return new Response(full.subarray(start, end + 1), {
      status: 206,
      headers: { 'Content-Range': `bytes ${start}-${end}/${total}` },
    });
  };

  const res = await prepararCargaPdf(
    'https://cdnscout.org/cita.pdf',
    FakeRangeTransport as never,
    new AbortController().signal,
    fakeFetch,
    { chunkSize: TARGETED_RANGE_CHUNK_SIZE, retryBaseMs: 0 },
  );
  assert.equal(res.kind, 'range');
  assert.equal(calls[0], 'bytes=0-262143');
});

test('error 5xx transitorio en rango intermedio reintenta y tiene éxito', async () => {
  const total = 4_000_000;
  const full = makeFakePdf(total);
  let midAttempts = 0;
  const fakeFetch = async (_url: string, init?: RequestInit) => {
    const range = (init?.headers as Record<string, string>).Range;
    const m = /^bytes=(\d+)-(\d+)$/.exec(range)!;
    const start = Number(m[1]);
    const end = Math.min(Number(m[2]), total - 1);
    if (start === 1_048_576 && ++midAttempts === 1) {
      return new Response('temporal', { status: 503 });
    }
    return new Response(full.subarray(start, end + 1), {
      status: 206,
      headers: { 'Content-Range': `bytes ${start}-${end}/${total}` },
    });
  };

  const res = await prepararCargaPdf(
    'https://cdnscout.org/retry.pdf',
    FakeRangeTransport as never,
    new AbortController().signal,
    fakeFetch,
    { retryBaseMs: 0 },
  );
  assert.equal(res.kind, 'range');
  if (res.kind === 'range') {
    const tr = res.transport as unknown as FakeRangeTransport;
    tr.requestDataRange(1_048_576, 2_097_152);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(midAttempts, 2);
    assert.equal(tr.received.length, 1);
    assert.deepEqual(tr.received[0].bytes, full.subarray(1_048_576, 2_097_152));
  }
});

test('error fatal 404/416 en rango intermedio rechaza fallo y dispara onFatalError (no cuelga)', async () => {
  const total = 4_000_000;
  const full = makeFakePdf(total);
  const fatales: Error[] = [];
  const fakeFetch = async (_url: string, init?: RequestInit) => {
    const range = (init?.headers as Record<string, string>).Range;
    const m = /^bytes=(\d+)-(\d+)$/.exec(range)!;
    const start = Number(m[1]);
    const end = Math.min(Number(m[2]), total - 1);
    if (start === 1_048_576) {
      return new Response('no existe', { status: 404 });
    }
    return new Response(full.subarray(start, end + 1), {
      status: 206,
      headers: { 'Content-Range': `bytes ${start}-${end}/${total}` },
    });
  };

  const res = await prepararCargaPdf(
    'https://cdnscout.org/404-mid.pdf',
    FakeRangeTransport as never,
    new AbortController().signal,
    fakeFetch,
    { retryBaseMs: 0, onFatalError: (e) => fatales.push(e) },
  );
  assert.equal(res.kind, 'range');
  if (res.kind === 'range') {
    const tr = res.transport as unknown as FakeRangeTransport;
    tr.requestDataRange(1_048_576, 2_097_152);
    await assert.rejects(res.fallo, /HTTP 404/);
    assert.equal(fatales.length, 1);
  }
});

test('abort() al cambiar de documento cancela sin disparar onFatalError', async () => {
  const total = 4_000_000;
  const full = makeFakePdf(total);
  const ctrl = new AbortController();
  const fatales: Error[] = [];
  const fakeFetch = async (_url: string, init?: RequestInit) => {
    const range = (init?.headers as Record<string, string>).Range;
    const m = /^bytes=(\d+)-(\d+)$/.exec(range)!;
    const start = Number(m[1]);
    const end = Math.min(Number(m[2]), total - 1);
    if (start === 1_048_576) {
      return new Promise<Response>((_res, rej) => {
        init?.signal?.addEventListener('abort', () => rej(new DOMException('Aborted', 'AbortError')));
      });
    }
    return new Response(full.subarray(start, end + 1), {
      status: 206,
      headers: { 'Content-Range': `bytes ${start}-${end}/${total}` },
    });
  };

  const res = await prepararCargaPdf(
    'https://cdnscout.org/abort.pdf',
    FakeRangeTransport as never,
    ctrl.signal,
    fakeFetch,
    { retryBaseMs: 0, onFatalError: (e) => fatales.push(e) },
  );
  assert.equal(res.kind, 'range');
  if (res.kind === 'range') {
    const tr = res.transport as unknown as FakeRangeTransport;
    tr.requestDataRange(1_048_576, 2_097_152);
    ctrl.abort();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(fatales.length, 0);
  }
});

test('respuesta 200 en rango intermedio cachea el archivo completo una sola vez', async () => {
  const total = 3_500_000;
  const full = makeFakePdf(total);
  let midCalls = 0;
  const fakeFetch = async (_url: string, init?: RequestInit) => {
    const range = (init?.headers as Record<string, string>).Range;
    const m = /^bytes=(\d+)-(\d+)$/.exec(range)!;
    const start = Number(m[1]);
    const end = Math.min(Number(m[2]), total - 1);
    if (start === 0) {
      return new Response(full.subarray(0, end + 1), {
        status: 206,
        headers: { 'Content-Range': `bytes 0-${end}/${total}` },
      });
    }
    midCalls++;
    return new Response(full, { status: 200 });
  };

  const res = await prepararCargaPdf(
    'https://cdnscout.org/mid200.pdf',
    FakeRangeTransport as never,
    new AbortController().signal,
    fakeFetch,
    { retryBaseMs: 0 },
  );
  assert.equal(res.kind, 'range');
  if (res.kind === 'range') {
    const tr = res.transport as unknown as FakeRangeTransport;
    await new Promise((r) => setTimeout(r, 15)); // termina cola (que devolvió 200 y llenó fullFileCache)
    const before = midCalls;
    tr.requestDataRange(1_048_576, 2_097_152);
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(midCalls, before);
    assert.deepEqual(tr.received[0].bytes, full.subarray(1_048_576, 2_097_152));
  }
});

test('respuesta 206 truncada se rechaza al validar longitud', async () => {
  const fakeFetch = async () =>
    new Response(new Uint8Array(100), {
      status: 206,
      headers: { 'Content-Range': 'bytes 0-999/5000' },
    });

  await assert.rejects(
    prepararCargaPdf(
      'https://cdnscout.org/truncado.pdf',
      FakeRangeTransport as never,
      new AbortController().signal,
      fakeFetch,
    ),
    /Longitud de bloque inicial inesperada/,
  );
});

test('PDF pequeño (<= 3 MiB) con fileSizeBytes usa GET directo en un solo viaje', async () => {
  assert.equal(shouldUseDirectFetch(DIRECT_FETCH_MAX_BYTES, false), true);
  assert.equal(shouldUseDirectFetch(DIRECT_FETCH_MAX_BYTES + 1, false), false);
  assert.equal(shouldUseDirectFetch(500_000, true), false);

  const bytes = makeFakePdf(2048);
  const ranges: Array<string | null> = [];
  const fakeFetch = async (_url: string, init?: RequestInit) => {
    ranges.push((init?.headers as Record<string, string> | undefined)?.Range ?? null);
    return new Response(bytes, { status: 200 });
  };

  const res = await prepararCargaPdf(
    'https://cdnscout.org/pequeno-conocido.pdf',
    FakeRangeTransport as never,
    new AbortController().signal,
    fakeFetch,
    { fileSizeBytes: 2048 },
  );
  assert.equal(res.kind, 'data');
  if (res.kind === 'data') assert.equal(res.data.byteLength, 2048);
  assert.deepEqual(ranges, [null]);
});

test('ETag distinto en rango intermedio aborta con error fatal para no mezclar versiones', async () => {
  const total = 4_000_000;
  const full = makeFakePdf(total);
  const fatales: Error[] = [];
  const fakeFetch = async (_url: string, init?: RequestInit) => {
    const range = (init?.headers as Record<string, string>).Range;
    const m = /^bytes=(\d+)-(\d+)$/.exec(range)!;
    const start = Number(m[1]);
    const end = Math.min(Number(m[2]), total - 1);
    return new Response(full.subarray(start, end + 1), {
      status: 206,
      headers: {
        'Content-Range': `bytes ${start}-${end}/${total}`,
        ETag: start === 0 ? '"v1"' : '"v2"',
      },
    });
  };

  const res = await prepararCargaPdf(
    'https://cdnscout.org/etag.pdf',
    FakeRangeTransport as never,
    new AbortController().signal,
    fakeFetch,
    { retryBaseMs: 0, onFatalError: (e) => fatales.push(e) },
  );
  assert.equal(res.kind, 'range');
  if (res.kind === 'range') {
    const tr = res.transport as unknown as FakeRangeTransport;
    tr.requestDataRange(1_048_576, 2_097_152);
    await assert.rejects(res.fallo, /ETag/);
    assert.equal(fatales.length, 1);
  }
});

test('respuesta 200 inesperada que supera maxFullFallbackBytes se rechaza sin llenar RAM', async () => {
  const total = 4_000_000;
  const full = makeFakePdf(total);
  const fakeFetch = async (_url: string, init?: RequestInit) => {
    const range = (init?.headers as Record<string, string>).Range;
    const m = /^bytes=(\d+)-(\d+)$/.exec(range)!;
    const start = Number(m[1]);
    const end = Math.min(Number(m[2]), total - 1);
    if (start === 0) {
      return new Response(full.subarray(0, end + 1), {
        status: 206,
        headers: { 'Content-Range': `bytes 0-${end}/${total}` },
      });
    }
    return new Response(full, {
      status: 200,
      headers: { 'Content-Length': String(total) },
    });
  };

  const res = await prepararCargaPdf(
    'https://cdnscout.org/enorme200.pdf',
    FakeRangeTransport as never,
    new AbortController().signal,
    fakeFetch,
    { retryBaseMs: 0, maxFullFallbackBytes: 2_000_000 },
  );
  assert.equal(res.kind, 'range');
  if (res.kind === 'range') {
    const tr = res.transport as unknown as FakeRangeTransport;
    tr.requestDataRange(1_048_576, 2_097_152);
    await assert.rejects(res.fallo, /demasiado grande/);
  }
});
