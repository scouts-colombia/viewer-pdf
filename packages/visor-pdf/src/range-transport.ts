import type * as PdfJs from 'pdfjs-dist';

export const DEFAULT_RANGE_CHUNK_SIZE = 1_048_576; // 1 MiB (Biblioteca)
export const TARGETED_RANGE_CHUNK_SIZE = 262_144; // 256 KiB (?page=N / citas Zulú)
export const DIRECT_FETCH_MAX_BYTES = 3 * 1024 * 1024; // 3 MiB: un solo GET
export const MAX_FULL_FALLBACK_BYTES = 50 * 1024 * 1024; // 50 MiB: cota ante 200 inesperado en rango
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

/** Decide si conviene descargar el PDF completo en un solo GET sin Range. */
export function shouldUseDirectFetch(fileSizeBytes: number | undefined, targetedPage: boolean): boolean {
  return (
    !targetedPage &&
    typeof fileSizeBytes === 'number' &&
    Number.isFinite(fileSizeBytes) &&
    fileSizeBytes > 0 &&
    fileSizeBytes <= DIRECT_FETCH_MAX_BYTES
  );
}

interface Span {
  start: number;
  end: number; // exclusive
  promise: Promise<Uint8Array>;
  /** Si es `true`, se mantiene tras resolver (cola XRef pre-descargada) hasta consumirse. */
  retain: boolean;
  consumedBytes: number;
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
  /** Tamaño conocido en bytes (p. ej. desde Strapi). Si es <= 3 MiB y no hay página destino, usa GET directo. */
  fileSizeBytes?: number;
  /** True cuando se abre una página puntual (?page=N o cita de Zulú). */
  targetedPage?: boolean;
  /** Límite de bytes aceptables si el servidor responde 200 OK a un rango intermedio. */
  maxFullFallbackBytes?: number;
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

function normalizarEtag(etag: string | null): string | null {
  if (!etag) return null;
  const trimmed = etag.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Arranca la descarga del PDF en paralelo con el arranque del worker de PDF.js.
 *
 * - Si se conoce el tamaño y pesa <= 3 MiB sin página específica, descarga el archivo
 *   en un solo GET (1 viaje de red, sin sobrecarga de rangos).
 * - Para PDFs grandes o aperturas dirigidas (?page=N / citas Zulú), pide el primer bloque
 *   con Range (`chunkSize`: 1 MiB o 256 KiB) y pre-descarga en paralelo la cola alineada
 *   (donde vive la tabla XRef), validando `ETag` entre bloques para detectar reemplazos
 *   en caliente y acotando respuestas `200 OK` inesperadas.
 * - Entrega siempre copias independientes (`.slice()`) cuando lee de un tramo retenido,
 *   porque PDF.js transfiere (`detach`) el `ArrayBuffer` al worker.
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
  const targetedPage = Boolean(opciones.targetedPage);
  const chunkSize = opciones.chunkSize ?? (targetedPage ? TARGETED_RANGE_CHUNK_SIZE : DEFAULT_RANGE_CHUNK_SIZE);
  const retryBaseMs = opciones.retryBaseMs ?? RETRY_BASE_MS;
  const maxFullFallbackBytes = opciones.maxFullFallbackBytes ?? MAX_FULL_FALLBACK_BYTES;

  if (shouldUseDirectFetch(opciones.fileSizeBytes, targetedPage)) {
    const res = await fetchFn(url, { signal });
    if (res.status !== 200) {
      throw new Error(`HTTP ${res.status} al cargar ${url}`);
    }
    const data = new Uint8Array(await res.arrayBuffer());
    return { kind: 'data', data };
  }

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
  const headEtag = normalizarEtag(headRes.headers.get('ETag'));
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
  const spans: Span[] = [];

  const eliminarSpan = (span: Span) => {
    const idx = spans.indexOf(span);
    if (idx !== -1) spans.splice(idx, 1);
  };

  signal.addEventListener(
    'abort',
    () => {
      spans.length = 0;
      fullFileCache = null;
    },
    { once: true },
  );

  const fetchRangeExact = async (begin: number, endExclusive: number): Promise<Uint8Array> => {
    if (fullFileCache) return fullFileCache.slice(begin, endExclusive);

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

        const resEtag = normalizarEtag(res.headers.get('ETag'));
        if (headEtag && resEtag && resEtag !== headEtag) {
          throw new RangeHttpError(
            `El documento cambió durante la descarga (ETag ${headEtag} !== ${resEtag})`,
            false,
          );
        }

        if (res.status === 200) {
          const contentLenHeader = Number(res.headers.get('Content-Length') ?? NaN);
          const declaredLen = Number.isFinite(contentLenHeader) ? contentLenHeader : total;
          if (declaredLen > maxFullFallbackBytes) {
            try {
              await res.body?.cancel();
            } catch {}
            throw new RangeHttpError(
              `Respuesta 200 inesperada demasiado grande (${declaredLen} B > límite ${maxFullFallbackBytes} B)`,
              false,
            );
          }

          const bytes = new Uint8Array(await res.arrayBuffer());
          if (bytes.byteLength !== total) {
            throw new RangeHttpError(
              `Respuesta 200 incompleta: recibidos ${bytes.byteLength}, esperados ${total}`,
              true,
            );
          }
          fullFileCache = bytes;
          spans.length = 0;
          return bytes.slice(begin, clampedEnd);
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

  const registrarSpan = (start: number, end: number, retain: boolean): Span => {
    const promise = fetchRangeExact(start, end);
    promise.catch(() => undefined);
    const span: Span = { start, end, promise, retain, consumedBytes: 0 };
    spans.push(span);
    if (!retain) {
      promise.then(
        () => eliminarSpan(span),
        () => eliminarSpan(span),
      );
    }
    return span;
  };

  const initialComplete = headBytes.byteLength === Math.min(chunkSize, total);

  const alignedTailStart = Math.max(
    headBytes.byteLength,
    Math.floor((total - chunkSize) / chunkSize) * chunkSize,
  );
  const tailStart = total <= chunkSize * 2 ? headBytes.byteLength : alignedTailStart;

  if (tailStart < total) {
    registrarSpan(tailStart, total, true);
  }

  const leerDeSpan = async (span: Span, sliceStart: number, sliceLen: number): Promise<Uint8Array> => {
    const bytes = await span.promise;
    const expectedSpanLen = span.end - span.start;
    if (bytes.byteLength !== expectedSpanLen) {
      throw new Error(`Span inválido: ${bytes.byteLength} !== ${expectedSpanLen}`);
    }
    const copy = bytes.slice(sliceStart, sliceStart + sliceLen);
    if (span.retain) {
      span.consumedBytes += sliceLen;
      if (span.consumedBytes >= expectedSpanLen) {
        eliminarSpan(span);
      }
    }
    return copy;
  };

  const obtenerTramo = async (begin: number, clampedEnd: number): Promise<Uint8Array> => {
    if (fullFileCache) return fullFileCache.slice(begin, clampedEnd);

    const intersecting = spans
      .filter((s) => s.end > begin && s.start < clampedEnd)
      .sort((a, b) => a.start - b.start);

    const exact = intersecting.find((s) => s.start <= begin && s.end >= clampedEnd);
    if (exact) {
      return leerDeSpan(exact, begin - exact.start, clampedEnd - begin);
    }

    const pieces: Array<Promise<Uint8Array>> = [];
    let cursor = begin;

    for (const s of intersecting) {
      if (s.end <= cursor) continue;
      if (s.start > cursor) {
        const gapEnd = Math.min(s.start, clampedEnd);
        const gapSpan = registrarSpan(cursor, gapEnd, false);
        pieces.push(leerDeSpan(gapSpan, 0, gapEnd - cursor));
        cursor = gapEnd;
      }
      const coverEnd = Math.min(s.end, clampedEnd);
      if (coverEnd > cursor) {
        pieces.push(leerDeSpan(s, cursor - s.start, coverEnd - cursor));
        cursor = coverEnd;
      }
      if (cursor >= clampedEnd) break;
    }

    if (cursor < clampedEnd) {
      const gapSpan = registrarSpan(cursor, clampedEnd, false);
      pieces.push(leerDeSpan(gapSpan, 0, clampedEnd - cursor));
    }

    const buffers = await Promise.all(pieces);
    if (buffers.length === 1) return buffers[0];

    const out = new Uint8Array(clampedEnd - begin);
    let pos = 0;
    for (const b of buffers) {
      out.set(b, pos);
      pos += b.byteLength;
    }
    if (pos !== out.byteLength) {
      throw new Error(`Ensamble incompleto: ${pos} !== ${out.byteLength}`);
    }
    return out;
  };

  if (!initialComplete) {
    spans.push({
      start: 0,
      end: headBytes.byteLength,
      promise: Promise.resolve(headBytes),
      retain: true,
      consumedBytes: 0,
    });
  }

  const transport = new PDFDataRangeTransportCtor(total, initialComplete ? headBytes : null, true);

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
