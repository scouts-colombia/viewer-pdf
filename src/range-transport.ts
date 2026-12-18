import type * as PdfJs from 'pdfjs-dist';

export const RANGE_CHUNK_SIZE = 1_048_576; // 1 MiB
const SMALL_PDF_THRESHOLD = 2_097_152; // 2 MiB

export interface ParsedContentRange {
  start: number;
  end: number;
  total: number;
}

export function parseContentRange(header: string | null): ParsedContentRange | null {
  if (!header) return null;
  const m = /^bytes\s+(\d+)-(\d+)\/(\d+)$/i.exec(header.trim());
  if (!m) return null;
  const start = Number(m[1]);
  const end = Number(m[2]);
  const total = Number(m[3]);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || !Number.isSafeInteger(total)) {
    return null;
  }
  if (start < 0 || end < start || total <= end) return null;
  return { start, end, total };
}

interface PendingSpan {
  start: number;
  end: number; // exclusive
  promise: Promise<Uint8Array>;
}

export type CargaPdf =
  | { kind: 'data'; data: Uint8Array }
  | { kind: 'range'; transport: PdfJs.PDFDataRangeTransport; length: number };

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/**
 * Arranca la descarga del PDF en paralelo con el arranque del worker de PDF.js.
 *
 * - Pide los primeros 256 KiB con Range. Si el servidor devuelve 200 (sin Range)
 *   o el archivo completo entra en ese primer bloque, entrega `data` directo.
 * - Si el archivo es más grande, pre-descarga en segundo plano la cola (donde
 *   vive la tabla XRef) o el resto del archivo si pesa <= 768 KiB, y entrega un
 *   `PDFDataRangeTransport` que sirve cualquier tramo ya pedido sin duplicarlo.
 * - Evita por completo el stream 200 que bloquea la caché HTTP de Chrome e
 *   impide que los rangos de la página 1 avancen en PDFs pesados.
 */
export async function prepararCargaPdf(
  url: string,
  PDFDataRangeTransportCtor: typeof PdfJs.PDFDataRangeTransport,
  signal: AbortSignal,
  fetchFn: FetchLike = fetch,
): Promise<CargaPdf> {
  const headRes = await fetchFn(url, {
    headers: { Range: `bytes=0-${RANGE_CHUNK_SIZE - 1}` },
    signal,
  });

  if (headRes.status === 200) {
    const buf = new Uint8Array(await headRes.arrayBuffer());
    return { kind: 'data', data: buf };
  }

  if (headRes.status !== 206) {
    throw new Error(`HTTP ${headRes.status} al cargar ${url}`);
  }

  const parsed = parseContentRange(headRes.headers.get('Content-Range'));
  const headBytes = new Uint8Array(await headRes.arrayBuffer());

  if (!parsed || parsed.start !== 0) {
    throw new Error(`Content-Range inválido: ${headRes.headers.get('Content-Range')}`);
  }

  const total = parsed.total;
  if (headBytes.byteLength >= total) {
    return { kind: 'data', data: headBytes };
  }

  const prefetchSpans: PendingSpan[] = [];

  const fetchRangeBytes = async (begin: number, endExclusive: number): Promise<Uint8Array> => {
    const clampedEnd = Math.min(endExclusive, total);
    const res = await fetchFn(url, {
      headers: { Range: `bytes=${begin}-${clampedEnd - 1}` },
      signal,
    });
    if (res.status !== 206 && res.status !== 200) {
      throw new Error(`HTTP ${res.status} al leer rango ${begin}-${clampedEnd - 1}`);
    }
    const bytes = new Uint8Array(await res.arrayBuffer());
    return res.status === 200 ? bytes.subarray(begin, clampedEnd) : bytes;
  };

  // Pre-descarga en paralelo mientras el worker compila e inicializa:
  // - PDF pequeño (<= 768 KiB): el resto del archivo en una sola petición.
  // - PDF grande: los últimos 256 KiB (tabla XRef y catálogo al final del PDF).
  const tailStart =
    total <= SMALL_PDF_THRESHOLD
      ? headBytes.byteLength
      : Math.max(headBytes.byteLength, total - RANGE_CHUNK_SIZE);

  if (tailStart < total) {
    const tailPromise = fetchRangeBytes(tailStart, total);
    // Evita rechazo no capturado si el documento se descarta antes de pedir la cola.
    tailPromise.catch(() => undefined);
    prefetchSpans.push({ start: tailStart, end: total, promise: tailPromise });
  }

  const transport = new PDFDataRangeTransportCtor(total, headBytes, true);

  transport.requestDataRange = (begin: number, end: number) => {
    const clampedEnd = Math.min(end, total);
    if (begin >= clampedEnd) return;

    // Si el tramo pedido cae dentro del bloque inicial ya en memoria: respuesta inmediata.
    if (begin >= 0 && clampedEnd <= headBytes.byteLength) {
      transport.onDataRange(begin, headBytes.subarray(begin, clampedEnd));
      return;
    }

    // Si cae dentro de un tramo ya pre-descargado (cola XRef / resto de PDF pequeño).
    const hit = prefetchSpans.find((s) => begin >= s.start && clampedEnd <= s.end);
    if (hit) {
      hit.promise
        .then((bytes) => {
          if (signal.aborted) return;
          const offset = begin - hit.start;
          transport.onDataRange(begin, bytes.subarray(offset, offset + (clampedEnd - begin)));
        })
        .catch(() => {
          // Si falla la pre-descarga y no fue aborto, reintenta directo.
          if (signal.aborted) return;
          fetchRangeBytes(begin, clampedEnd)
            .then((chunk) => {
              if (!signal.aborted) transport.onDataRange(begin, chunk);
            })
            .catch(() => undefined);
        });
      return;
    }

    fetchRangeBytes(begin, clampedEnd)
      .then((chunk) => {
        if (!signal.aborted) transport.onDataRange(begin, chunk);
      })
      .catch(() => undefined);
  };

  return { kind: 'range', transport, length: total };
}
