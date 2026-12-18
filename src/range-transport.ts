import type * as PdfJs from 'pdfjs-dist';

export const DEFAULT_RANGE_CHUNK_SIZE = 1_048_576; // 1 MiB (Biblioteca)
export const TARGETED_RANGE_CHUNK_SIZE = 262_144; // 256 KiB (?page=N / citas Zulú)
const MAX_RANGE_RETRIES = 2;
const RETRY_BASE_MS = 150;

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

interface Span {
  start: number;
  end: number; // exclusive
  promise: Promise<Uint8Array>;
}

export type CargaPdf =
  | { kind: 'data'; data: Uint8Array }
  | {
      kind: 'range';
      transport: PdfJs.PDFDataRangeTransport;
      length: number;
      chunkSize: number;
      /** Se rechaza si un rango irrecuperable falla (evita que PDF.js quede colgado). */
      fallo: Promise<never>;
    };

export interface PrepararCargaOpciones {
  chunkSize?: number;
  onFatalError?: (err: Error) => void;
  retryBaseMs?: number;
}

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

class RangeHttpError extends Error {
  readonly retryable: boolean;
  constructor(message: string, retryable: boolean) {
    super(message);
    this.retryable = retryable;
  }
}

function esperar(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new DOMException('Aborted', 'AbortError'));
      return;
    }
    const onAbort = () => {
      clearTimeout(id);
      reject(new DOMException('Aborted', 'AbortError'));
    };
    const id = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Arranca la descarga del PDF en paralelo con el arranque del worker de PDF.js.
 *
 * - Pide el primer bloque con Range (`chunkSize`: 1 MiB en Biblioteca, 256 KiB en ?page=N).
 *   Si el servidor devuelve 200 (sin Range) o el archivo completo cabe en ese bloque,
 *   entrega `data` directo.
 * - Si el archivo es más grande, pre-descarga en paralelo la cola alineada al tamaño de
 *   bloque (donde vive la tabla XRef) o el resto del archivo si pesa <= 2 * chunkSize,
 *   y entrega un `PDFDataRangeTransport` que reutiliza tramos parciales o completos ya
 *   pedidos sin duplicar descargas.
 * - Si falla un rango intermedio tras reintentos, propaga el error vía `fallo` y
 *   `onFatalError` para que el visor nunca quede cargando indefinidamente.
 */
export async function prepararCargaPdf(
  url: string,
  PDFDataRangeTransportCtor: typeof PdfJs.PDFDataRangeTransport,
  signal: AbortSignal,
  fetchFn: FetchLike = fetch,
  opciones: PrepararCargaOpciones = {},
): Promise<CargaPdf> {
  const chunkSize = opciones.chunkSize ?? DEFAULT_RANGE_CHUNK_SIZE;
  const retryBaseMs = opciones.retryBaseMs ?? RETRY_BASE_MS;

  const headRes = await fetchFn(url, {
    headers: { Range: `bytes=0-${chunkSize - 1}` },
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
  const expectedHeadLen = parsed.end - parsed.start + 1;
  if (headBytes.byteLength !== expectedHeadLen) {
    throw new Error(
      `Longitud de bloque inicial inesperada: recibidos ${headBytes.byteLength}, esperados ${expectedHeadLen}`,
    );
  }

  const total = parsed.total;
  if (headBytes.byteLength >= total) {
    return { kind: 'data', data: headBytes };
  }

  let fatalNotified = false;
  let rejectFallo!: (err: Error) => void;
  const fallo = new Promise<never>((_resolve, reject) => {
    rejectFallo = reject;
  });
  // Evita unhandledRejection si el documento se abre bien y luego nadie hace await a `fallo`.
  fallo.catch(() => undefined);

  const notificarErrorFatal = (err: unknown) => {
    if (signal.aborted || fatalNotified) return;
    fatalNotified = true;
    const error = err instanceof Error ? err : new Error(String(err));
    rejectFallo(error);
    opciones.onFatalError?.(error);
  };

  // Caché de cuerpo completo si el servidor respondiera 200 a un rango intermedio.
  let fullFileCache: Uint8Array | null = null;
  const spans: Span[] = [
    { start: 0, end: headBytes.byteLength, promise: Promise.resolve(headBytes) },
  ];

  const fetchRangeExact = async (begin: number, endExclusive: number): Promise<Uint8Array> => {
    if (fullFileCache) return fullFileCache.subarray(begin, endExclusive);

    const clampedEnd = Math.min(endExclusive, total);
    const expectedLen = clampedEnd - begin;
    let lastError: unknown;

    for (let attempt = 0; attempt <= MAX_RANGE_RETRIES; attempt++) {
      if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
      try {
        const res = await fetchFn(url, {
          headers: { Range: `bytes=${begin}-${clampedEnd - 1}` },
          signal,
        });

        if (res.status === 200) {
          const bytes = new Uint8Array(await res.arrayBuffer());
          if (bytes.byteLength !== total) {
            throw new RangeHttpError(
              `Respuesta 200 incompleta: recibidos ${bytes.byteLength}, esperados ${total}`,
              true,
            );
          }
          fullFileCache = bytes;
          return bytes.subarray(begin, clampedEnd);
        }

        if (res.status !== 206) {
          const retryable = res.status === 408 || res.status === 429 || res.status >= 500;
          throw new RangeHttpError(
            `HTTP ${res.status} al leer rango ${begin}-${clampedEnd - 1}`,
            retryable,
          );
        }

        const cr = parseContentRange(res.headers.get('Content-Range'));
        if (!cr || cr.start !== begin || cr.end !== clampedEnd - 1 || cr.total !== total) {
          throw new RangeHttpError(
            `Content-Range inesperado (${res.headers.get('Content-Range')}) para ${begin}-${clampedEnd - 1}/${total}`,
            true,
          );
        }

        const bytes = new Uint8Array(await res.arrayBuffer());
        if (bytes.byteLength !== expectedLen) {
          throw new RangeHttpError(
            `Bloque truncado: recibidos ${bytes.byteLength}, esperados ${expectedLen}`,
            true,
          );
        }
        return bytes;
      } catch (err) {
        if (signal.aborted) throw err;
        lastError = err;
        const retryable = err instanceof RangeHttpError ? err.retryable : true;
        if (!retryable || attempt === MAX_RANGE_RETRIES) throw err;
        await esperar(retryBaseMs * (attempt + 1), signal);
      }
    }

    throw lastError;
  };

  const registrarSpan = (start: number, end: number): Span => {
    const promise = fetchRangeExact(start, end);
    // Evita rechazo no capturado si el span pre-descargado falla antes de solicitarse.
    promise.catch(() => undefined);
    const span: Span = { start, end, promise };
    spans.push(span);
    return span;
  };

  // Pre-descarga en paralelo mientras el worker compila e inicializa:
  // - PDF pequeño (<= 2 * chunkSize): el resto del archivo en una sola petición.
  // - PDF grande: bloque de cola alineado a múltiplos de `chunkSize` para coincidir
  //   con los rangos que PDF.js pide al leer la tabla XRef.
  const alignedTailStart = Math.max(
    headBytes.byteLength,
    Math.floor((total - chunkSize) / chunkSize) * chunkSize,
  );
  const tailStart = total <= chunkSize * 2 ? headBytes.byteLength : alignedTailStart;

  if (tailStart < total) {
    registrarSpan(tailStart, total);
  }

  /**
   * Resuelve `[begin, clampedEnd)` combinando tramos ya descargados o en vuelo
   * (solapamiento completo o parcial) y pidiendo por red solo los huecos faltantes.
   */
  const obtenerTramo = async (begin: number, clampedEnd: number): Promise<Uint8Array> => {
    if (fullFileCache) return fullFileCache.subarray(begin, clampedEnd);

    // Recoge tramos existentes que intersectan [begin, clampedEnd) ordenados por inicio.
    const intersecting = spans
      .filter((s) => s.end > begin && s.start < clampedEnd)
      .sort((a, b) => a.start - b.start);

    // Camino rápido: un único tramo cubre el rango pedido entero.
    const exact = intersecting.find((s) => s.start <= begin && s.end >= clampedEnd);
    if (exact) {
      const bytes = await exact.promise;
      const offset = begin - exact.start;
      return bytes.subarray(offset, offset + (clampedEnd - begin));
    }

    // Divide [begin, clampedEnd) en piezas cubiertas y huecos descubiertos.
    const pieces: Array<{ start: number; end: number; promise: Promise<Uint8Array> }> = [];
    let cursor = begin;

    for (const s of intersecting) {
      if (s.end <= cursor) continue;
      if (s.start > cursor) {
        const gapEnd = Math.min(s.start, clampedEnd);
        const gapSpan = registrarSpan(cursor, gapEnd);
        pieces.push({ start: cursor, end: gapEnd, promise: gapSpan.promise });
        cursor = gapEnd;
      }
      const coverEnd = Math.min(s.end, clampedEnd);
      if (coverEnd > cursor) {
        const sliceStart = cursor - s.start;
        const sliceLen = coverEnd - cursor;
        pieces.push({
          start: cursor,
          end: coverEnd,
          promise: s.promise.then((b) => b.subarray(sliceStart, sliceStart + sliceLen)),
        });
        cursor = coverEnd;
      }
      if (cursor >= clampedEnd) break;
    }

    if (cursor < clampedEnd) {
      const gapSpan = registrarSpan(cursor, clampedEnd);
      pieces.push({ start: cursor, end: clampedEnd, promise: gapSpan.promise });
    }

    const buffers = await Promise.all(pieces.map((p) => p.promise));
    if (buffers.length === 1) return buffers[0];

    const out = new Uint8Array(clampedEnd - begin);
    let pos = 0;
    for (const b of buffers) {
      out.set(b, pos);
      pos += b.byteLength;
    }
    return out;
  };

  const transport = new PDFDataRangeTransportCtor(total, headBytes, true);

  transport.requestDataRange = (begin: number, end: number) => {
    const clampedEnd = Math.min(end, total);
    if (begin >= clampedEnd || signal.aborted) return;

    obtenerTramo(begin, clampedEnd)
      .then((chunk) => {
        if (!signal.aborted) transport.onDataRange(begin, chunk);
      })
      .catch((err) => {
        notificarErrorFatal(err);
      });
  };

  return { kind: 'range', transport, length: total, chunkSize, fallo };
}
