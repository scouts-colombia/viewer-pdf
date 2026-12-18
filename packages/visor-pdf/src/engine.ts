import * as pdfjsLib from 'pdfjs-dist';
import { TextLayer } from 'pdfjs-dist';
import type { PDFDocumentProxy, PDFPageProxy, PageViewport } from 'pdfjs-dist';
import type { EventBus, PDFFindController } from 'pdfjs-dist/web/pdf_viewer.mjs';
import { ubicarFragmento, type ItemTexto } from './citas.ts';
import type { Cita } from './mensajes.ts';
import {
  DEFAULT_RANGE_CHUNK_SIZE,
  prepararCargaPdf,
  TARGETED_RANGE_CHUNK_SIZE,
} from './range-transport.ts';
import { computeCanvasBackingSize, isPageInViewport } from './viewport.ts';

export const PDFJS_VERSION: string = pdfjsLib.version;

const DESKTOP_MAX_CANVAS_PIXELS = 4096 * 4096; // ~16.7 MP
const MOBILE_MAX_CANVAS_PIXELS = 2560 * 2560; // ~6.55 MP (protege iOS Safari)
const MIN_SCALE = 0.25;
const MAX_SCALE = 4;
const ZOOM_STEP = 0.25;

// Macrotarea de 0 ms (evita el recorte de 4 ms de setTimeout anidado y también
// corre en pestañas ocultas o headless, a diferencia de requestAnimationFrame).
const colaCeder: Array<() => void> = [];
let canalCeder: MessageChannel | null = null;
function cederHilo(fn: () => void) {
  if (typeof MessageChannel === 'undefined') {
    setTimeout(fn, 0);
    return;
  }
  if (!canalCeder) {
    canalCeder = new MessageChannel();
    canalCeder.port1.onmessage = () => {
      const next = colaCeder.shift();
      if (!next) return;
      try {
        next();
      } catch (err) {
        console.error('[visor-pdf] onContinue falló:', err);
      }
    };
  }
  colaCeder.push(fn);
  canalCeder.port2.postMessage(null);
}

let pdfViewerModPromise: Promise<typeof import('pdfjs-dist/web/pdf_viewer.mjs')> | null = null;
function cargarModuloBusqueda() {
  if (!pdfViewerModPromise) {
    pdfViewerModPromise = import('pdfjs-dist/web/pdf_viewer.mjs').catch((err) => {
      pdfViewerModPromise = null;
      throw err;
    });
  }
  return pdfViewerModPromise;
}

function isCompactMemoryDevice(): boolean {
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent || '';
  if (/iPad|iPhone|iPod/i.test(ua)) return true;
  if (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1) return true;
  if (typeof window !== 'undefined' && window.matchMedia?.('(pointer: coarse)').matches) return true;
  return false;
}

function normalizeAssetBaseUrl(base?: string): string {
  const raw = (base && base.trim()) || `/pdfjs/${PDFJS_VERSION}/`;
  return raw.endsWith('/') ? raw : `${raw}/`;
}

export interface ViewerState {
  totalPages: number;
  currentPage: number;
  scale: number;
  fitMode: 'none' | 'width' | 'page';
  loading: boolean;
  spreadMode: boolean;
}

export interface LoadDocumentOptions {
  /** Página inicial (1-based). Si se omite o es 0, abre en la página 1. */
  page?: number;
  /** Tamaño conocido en bytes (p. ej. desde Strapi) para elegir GET directo vs Range. */
  fileSizeBytes?: number;
  /** Callback justo al abrir el documento (antes de pintar páginas). */
  onReady?: (info: { numPages: number }) => void;
  /** Callback al pintar el primer canvas visible. */
  onFirstPageRendered?: (info: { pageNum: number; durationMs: number }) => void;
  /** Error fatal en un rango posterior a abrir el documento. */
  onFatalRangeError?: (err: Error) => void;
}

export interface EngineOptions {
  scrollRoot: HTMLElement;
  pagesEl: HTMLElement;
  assetBaseUrl?: string;
  /** Worker pre-iniciado desde la página anfitriona para arrancar en paralelo. */
  workerPort?: Worker;
  maxCanvasPixels?: number;
  onStateChange: (state: ViewerState) => void;
  onFallbackWorker?: () => void;
}

interface PageMeta {
  viewport1: PageViewport;
}

interface PageCache {
  canvas: HTMLCanvasElement;
  textLayer: HTMLDivElement;
  capaCitas: HTMLDivElement;
  textoPagina: { items: ItemTexto[]; divs: Node[]; strs: string[] } | null;
  renderTask: { cancel: () => void } | null;
  highlighter: TextHighlighter | null;
}

interface ScrollAnchor {
  pageNum: number;
  ratioFromViewportMid: number;
}

interface ZoomAnimation {
  canvas: HTMLCanvasElement;
  scaleX: number;
  scaleY: number;
}

type BusListener = (evt: any) => void;

export class SimpleEventBus {
  private listeners = new Map<string, Set<BusListener>>();

  on(name: string, fn: BusListener, opts?: { signal?: AbortSignal }) {
    if (opts?.signal?.aborted) return;
    let set = this.listeners.get(name);
    if (!set) {
      set = new Set();
      this.listeners.set(name, set);
    }
    set.add(fn);
    opts?.signal?.addEventListener('abort', () => set?.delete(fn), { once: true });
  }

  dispatch(name: string, evt: any) {
    const set = this.listeners.get(name);
    if (!set) return;
    for (const fn of [...set]) fn(evt);
  }

  clear() {
    this.listeners.clear();
  }
}

// TextHighlighter no se exporta desde pdfjs-dist — replicado del visor oficial.
class TextHighlighter {
  private fc: PDFFindController;
  private eb: EventBus;
  private pageIdx: number;
  private textDivs: Node[] | null = null;
  private textContentItemsStr: string[] | null = null;
  private matches: Array<{ begin: { divIdx: number; offset: number }; end: { divIdx: number; offset: number } }> = [];
  private enabled = false;
  private abortCtrl: AbortController | null = null;

  constructor(fc: PDFFindController, eb: EventBus, pageIndex: number) {
    this.fc = fc;
    this.eb = eb;
    this.pageIdx = pageIndex;
  }

  setTextMapping(divs: Node[], texts: string[]) {
    this.textDivs = divs;
    this.textContentItemsStr = texts;
  }

  enable() {
    if (!this.textDivs || !this.textContentItemsStr || this.enabled) return;
    this.enabled = true;
    if (!this.abortCtrl) {
      this.abortCtrl = new AbortController();
      (this.eb as any)._on(
        'updatetextlayermatches',
        (evt: { pageIndex: number }) => {
          if (evt.pageIndex === this.pageIdx || evt.pageIndex === -1) this._update();
        },
        { signal: this.abortCtrl.signal },
      );
    }
    this._update();
  }

  disable() {
    if (!this.enabled) return;
    this.enabled = false;
    this.abortCtrl?.abort();
    this.abortCtrl = null;
    this._update(true);
  }

  private _convert(matches: number[] | null, lengths: number[] | null) {
    if (!matches || !this.textContentItemsStr) return [];
    const strs = this.textContentItemsStr;
    let i = 0;
    let iIdx = 0;
    const end = strs.length - 1;
    const out: typeof this.matches = [];
    for (let m = 0; m < matches.length; m++) {
      let mIdx = matches[m];
      while (i !== end && mIdx >= iIdx + strs[i].length) {
        iIdx += strs[i].length;
        i++;
      }
      const match: any = { begin: { divIdx: i, offset: mIdx - iIdx } };
      mIdx += lengths![m];
      while (i !== end && mIdx > iIdx + strs[i].length) {
        iIdx += strs[i].length;
        i++;
      }
      match.end = { divIdx: i, offset: mIdx - iIdx };
      out.push(match);
    }
    return out;
  }

  private _render(matches: typeof this.matches) {
    if (!matches.length || !this.textDivs || !this.textContentItemsStr) return;
    const { fc, pageIdx, textDivs: divs, textContentItemsStr: strs } = this;
    const isSelPage = pageIdx === (fc.selected?.pageIdx ?? -1);
    const selIdx = fc.selected?.matchIdx ?? -1;
    const hlAll = (fc as any).state?.highlightAll ?? true;
    let prevEnd: any = null;
    const INF = { divIdx: -1, offset: undefined as any };

    const appendSpan = (dIdx: number, from: number, to: number | undefined, cls?: string) => {
      let el = divs[dIdx] as HTMLElement;
      if (el.nodeType === Node.TEXT_NODE) {
        const wrap = document.createElement('span');
        el.before(wrap);
        wrap.append(el);
        (divs as HTMLElement[])[dIdx] = wrap;
        el = wrap;
      }
      const text = document.createTextNode(strs[dIdx].substring(from, to as number));
      if (cls) {
        const sp = document.createElement('span');
        sp.className = cls + ' appended';
        sp.append(text);
        el.append(sp);
        return cls.includes('selected') ? sp : null;
      }
      el.append(text);
      return 0 as any;
    };

    const beginText = (pos: any, cls?: string) => {
      (divs[pos.divIdx] as HTMLElement).textContent = '';
      return appendSpan(pos.divIdx, 0, pos.offset, cls);
    };

    let i0 = selIdx;
    let i1 = i0 + 1;
    if (hlAll) {
      i0 = 0;
      i1 = matches.length;
    } else if (!isSelPage) {
      return;
    }

    for (let i = i0; i < i1; i++) {
      const { begin, end } = matches[i];
      const isSel = isSelPage && i === selIdx;
      const sfx = isSel ? ' selected' : '';
      let selSpan: any = null;
      if (!prevEnd || begin.divIdx !== prevEnd.divIdx) {
        if (prevEnd !== null) appendSpan(prevEnd.divIdx, prevEnd.offset, INF.offset);
        beginText(begin);
      } else {
        appendSpan(prevEnd.divIdx, prevEnd.offset, begin.offset);
      }
      if (begin.divIdx === end.divIdx) {
        selSpan = appendSpan(begin.divIdx, begin.offset, end.offset, 'highlight' + sfx);
      } else {
        selSpan = appendSpan(begin.divIdx, begin.offset, INF.offset, 'highlight begin' + sfx);
        for (let n = begin.divIdx + 1; n < end.divIdx; n++) {
          (divs[n] as HTMLElement).className = 'highlight middle' + sfx;
        }
        beginText(end, 'highlight end' + sfx);
      }
      prevEnd = end;
      if (isSel && selSpan) {
        fc.scrollMatchIntoView({ element: selSpan, pageIndex: pageIdx, matchIndex: selIdx });
      }
    }
    if (prevEnd) appendSpan(prevEnd.divIdx, prevEnd.offset, INF.offset);
  }

  _update(reset = false) {
    if (!this.enabled && !reset) return;
    const divs = this.textDivs;
    const strs = this.textContentItemsStr;
    if (!divs || !strs) return;
    let cleared = -1;
    for (const m of this.matches) {
      const from = Math.max(cleared, m.begin.divIdx);
      for (let n = from; n <= m.end.divIdx; n++) {
        const d = divs[n] as HTMLElement;
        d.textContent = strs[n];
        d.className = '';
      }
      cleared = m.end.divIdx + 1;
    }
    if (!(this.fc as any).highlightMatches || reset) return;
    const pm = (this.fc as any).pageMatches?.[this.pageIdx] ?? null;
    const pl = (this.fc as any).pageMatchesLength?.[this.pageIdx] ?? null;
    this.matches = this._convert(pm, pl);
    this._render(this.matches);
  }
}

interface Busqueda {
  bus: EventBus;
  fc: PDFFindController;
  corte: AbortController;
}

type Caja = { left: number; top: number; right: number; bottom: number };

function unirPorLinea(rects: DOMRect[]): Caja[] {
  const cajas: Caja[] = [];
  const ordenados = rects
    .filter((r) => r.width >= 1 && r.height >= 1)
    .sort((a, b) => a.top - b.top || a.left - b.left);
  for (const r of ordenados) {
    const alto = r.bottom - r.top;
    const linea = cajas.find(
      (c) => Math.abs(c.top - r.top) < alto / 2 && r.left - c.right < alto && c.left - r.right < alto,
    );
    if (linea) {
      linea.left = Math.min(linea.left, r.left);
      linea.right = Math.max(linea.right, r.right);
      linea.top = Math.min(linea.top, r.top);
      linea.bottom = Math.max(linea.bottom, r.bottom);
    } else {
      cajas.push({ left: r.left, top: r.top, right: r.right, bottom: r.bottom });
    }
  }
  return cajas;
}

function puntoEnTexto(div: Node, offset: number): [Node, number] {
  const walker = document.createTreeWalker(div, NodeFilter.SHOW_TEXT);
  let resto = offset;
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    const largo = n.textContent!.length;
    if (resto <= largo) return [n, resto];
    resto -= largo;
  }
  return [div, div.childNodes.length];
}

function snapZoom(val: number): number {
  return Math.round(val * 100) / 100;
}

export class PdfVisorEngine {
  readonly eventBus = new SimpleEventBus();
  readonly assetBaseUrl: string;

  private readonly scrollRoot: HTMLElement;
  private readonly pagesEl: HTMLElement;
  private readonly onStateChange: (state: ViewerState) => void;
  private readonly onFallbackWorker?: () => void;
  private readonly maxCanvasPixels: number;
  private readonly lifecycleAbort = new AbortController();

  private worker: pdfjsLib.PDFWorker | null = null;
  private ownedWorkerPort: Worker | null = null;
  private providedWorkerPort: Worker | undefined;
  private destroyed = false;

  private pdfDoc: PDFDocumentProxy | null = null;
  private tarea: pdfjsLib.PDFDocumentLoadingTask | null = null;
  private cargaAbort: AbortController | null = null;
  private carga = 0;

  private observer: IntersectionObserver;
  private resizeObserver: ResizeObserver | null = null;
  private lastMeasuredWidth = 0;
  private lastMeasuredHeight = 0;
  private resizeTimer: number | null = null;

  private busqueda: Busqueda | null = null;
  private busquedaPromesa: Promise<Busqueda | null> | null = null;
  private busquedaDoc: PDFDocumentProxy | null = null;
  private findPendiente: { query?: string } | null = null;

  private readonly state: ViewerState = {
    totalPages: 0,
    currentPage: 1,
    scale: 1.0,
    fitMode: 'width',
    loading: false,
    spreadMode: false,
  };

  private readonly pageMeta = new Map<number, PageMeta>();
  private readonly pageCache = new Map<number, PageCache>();
  private readonly citasPorPagina = new Map<number, string[]>();

  private oculto = false;
  private paginaInicial = 1;
  private placeholdersListos = false;
  private pendingFirstCanvasCallback: ((pageNum: number) => void) | null = null;
  private rerenderVersion = 0;
  private rerenderPromise: Promise<void> | null = null;
  private rerenderQueued = false;

  constructor(options: EngineOptions) {
    this.scrollRoot = options.scrollRoot;
    this.pagesEl = options.pagesEl;
    this.assetBaseUrl = normalizeAssetBaseUrl(options.assetBaseUrl);
    this.providedWorkerPort = options.workerPort;
    this.onStateChange = options.onStateChange;
    this.onFallbackWorker = options.onFallbackWorker;
    this.maxCanvasPixels =
      options.maxCanvasPixels ?? (isCompactMemoryDevice() ? MOBILE_MAX_CANVAS_PIXELS : DESKTOP_MAX_CANVAS_PIXELS);

    this.eventBus.on(
      'find',
      (evt: { query?: string }) => {
        if (this.busqueda) return;
        if (!evt?.query) {
          this.findPendiente = null;
          return;
        }
        if (!this.pdfDoc) return;
        this.findPendiente = evt;
        const doc = this.pdfDoc;
        void this.asegurarBusqueda(doc)
          .then((b) => {
            if (!b || this.pdfDoc !== doc || !this.findPendiente?.query) return;
            const pendiente = this.findPendiente;
            this.findPendiente = null;
            b.bus.dispatch('find', pendiente);
          })
          .catch((err) => console.error('[visor-pdf] búsqueda:', err));
      },
      { signal: this.lifecycleAbort.signal },
    );

    this.observer = new IntersectionObserver(this.handleIntersection, {
      root: this.scrollRoot,
      rootMargin: '150% 0px',
      threshold: 0,
    });

    this.scrollRoot.addEventListener('scroll', this.updateCurrentPageFromScroll, {
      passive: true,
      signal: this.lifecycleAbort.signal,
    });

    this.lastMeasuredWidth = this.scrollRoot.clientWidth;
    this.lastMeasuredHeight = this.scrollRoot.clientHeight;
    if (typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver(() => {
        if (this.destroyed || this.state.totalPages === 0) return;
        const w = this.scrollRoot.clientWidth;
        const h = this.scrollRoot.clientHeight;
        if (w <= 0 || h <= 0) return;
        const widthChanged = Math.abs(w - this.lastMeasuredWidth) >= 2;
        const heightChanged = Math.abs(h - this.lastMeasuredHeight) >= 2;
        if (!widthChanged && !(this.state.fitMode === 'page' && heightChanged)) return;
        this.lastMeasuredWidth = w;
        this.lastMeasuredHeight = h;
        if (this.resizeTimer !== null) window.clearTimeout(this.resizeTimer);
        this.resizeTimer = window.setTimeout(() => {
          this.resizeTimer = null;
          if (!this.destroyed && this.state.totalPages > 0) this.requestRerender();
        }, 60);
      });
      this.resizeObserver.observe(this.scrollRoot);
    }
  }

  /** Arranca el Web Worker de PDF.js por anticipado (en paralelo con el fetch del PDF). */
  iniciarWorker(): void {
    if (this.destroyed || this.worker) return;
    const workerUrl = `${this.assetBaseUrl}pdf.worker.min.mjs`;
    pdfjsLib.GlobalWorkerOptions.workerSrc = workerUrl;

    let port = this.providedWorkerPort;
    if (!port && typeof Worker !== 'undefined') {
      try {
        port = new Worker(workerUrl, { type: 'module' });
        this.ownedWorkerPort = port;
      } catch {
        port = undefined;
      }
    }

    if (port) {
      this.worker = pdfjsLib.PDFWorker.create({ port });
    } else {
      this.worker = pdfjsLib.PDFWorker.create({});
    }

    if (!this.worker.port) {
      this.onFallbackWorker?.();
    }
  }

  prepararBusqueda(): void {
    if (this.destroyed) return;
    cargarModuloBusqueda().catch((err) => console.error('[visor-pdf] búsqueda:', err));
    if (this.pdfDoc && !this.busqueda) {
      this.asegurarBusqueda(this.pdfDoc).catch((err) => console.error('[visor-pdf] búsqueda:', err));
    }
  }

  async loadDocument(url: URL, options: LoadDocumentOptions = {}): Promise<void> {
    if (this.destroyed) return;
    const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
    this.iniciarWorker();

    const id = ++this.carga;
    this.descartarDocumento();
    const pagina = options.page && options.page > 0 ? Math.floor(options.page) : 0;
    const enPagina = pagina > 0;
    this.paginaInicial = enPagina ? pagina : 1;
    this.setState({
      totalPages: 0,
      currentPage: 1,
      scale: 1,
      fitMode: 'width',
      spreadMode: false,
      loading: true,
    });

    const abort = new AbortController();
    this.cargaAbort = abort;
    let abierto = false;
    let errorFatalAntesDeAbrir: Error | null = null;

    try {
      const chunkSize = enPagina ? TARGETED_RANGE_CHUNK_SIZE : DEFAULT_RANGE_CHUNK_SIZE;
      const fuente = await prepararCargaPdf(
        url.toString(),
        pdfjsLib.PDFDataRangeTransport,
        abort.signal,
        fetch,
        {
          chunkSize,
          fileSizeBytes: options.fileSizeBytes,
          targetedPage: enPagina,
          onFatalError: (err) => {
            if (id !== this.carga || this.destroyed) return;
            if (abierto) {
              this.descartarDocumento();
              options.onFatalRangeError?.(err);
            } else {
              errorFatalAntesDeAbrir = err;
            }
          },
        },
      );
      if (id !== this.carga || this.destroyed) return;

      const baseOpts = {
        cMapUrl: `${this.assetBaseUrl}cmaps/`,
        cMapPacked: true,
        standardFontDataUrl: `${this.assetBaseUrl}standard_fonts/`,
        wasmUrl: `${this.assetBaseUrl}wasm/`,
        enableXfa: false,
        useSystemFonts: true,
        useWorkerFetch: true,
        disableStream: true,
        // Siempre true en Range: evita tormenta de descarga completa en PDFs de 25-82 MB.
        disableAutoFetch: true,
        rangeChunkSize: chunkSize,
        worker: this.worker ?? undefined,
      };

      const task = pdfjsLib.getDocument(
        fuente.kind === 'data'
          ? { ...baseOpts, data: fuente.data }
          : { ...baseOpts, range: fuente.transport },
      );
      this.tarea = task;

      const doc =
        fuente.kind === 'range'
          ? await Promise.race([task.promise, fuente.fallo])
          : await task.promise;

      if (id !== this.carga || this.destroyed) return;
      if (errorFatalAntesDeAbrir) throw errorFatalAntesDeAbrir;
      abierto = true;
      this.pdfDoc = doc;
      options.onReady?.({ numPages: doc.numPages });

      this.setState({ totalPages: doc.numPages, currentPage: 1, loading: false });
      await this.buildPlaceholders((pageNum) => {
        const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
        options.onFirstPageRendered?.({ pageNum, durationMs: Math.round(now - t0) });
      });
    } catch (err) {
      if (id === this.carga && !this.destroyed) {
        this.descartarDocumento();
        throw err;
      }
    }
  }

  getPdfDocument(): PDFDocumentProxy | null {
    return this.pdfDoc;
  }

  getState(): Readonly<ViewerState> {
    return { ...this.state };
  }

  getCurrentScale(): number {
    const renderedCanvas = this.pagesEl.querySelector<HTMLCanvasElement>(
      `[data-page="${this.state.currentPage}"] canvas`,
    );
    const renderedScale = Number(renderedCanvas?.dataset.scale);
    if (Number.isFinite(renderedScale) && renderedScale > 0) return renderedScale;
    return this.effectiveScaleForPage(this.state.currentPage);
  }

  goToPage(pageNum: number, behavior: ScrollBehavior = 'smooth'): void {
    if (this.destroyed) return;
    if (!this.placeholdersListos) {
      this.paginaInicial = pageNum;
      return;
    }
    const clamped = Math.max(1, Math.min(this.state.totalPages, pageNum));
    this.state.currentPage = clamped;

    const placeholder = this.pagesEl.querySelector<HTMLElement>(`[data-page="${clamped}"]`);
    if (placeholder) this.scrollToElement(placeholder, behavior);
    this.onStateChange({ ...this.state });
  }

  setScale(newScale: number): void {
    if (this.destroyed) return;
    this.state.scale = Math.max(MIN_SCALE, Math.min(MAX_SCALE, newScale));
    this.state.fitMode = 'none';
    this.requestRerender();
    this.onStateChange({ ...this.state });
  }

  zoomIn(): void {
    this.setScale(Math.min(MAX_SCALE, snapZoom(this.getCurrentScale() + ZOOM_STEP)));
  }

  zoomOut(): void {
    this.setScale(Math.max(MIN_SCALE, snapZoom(this.getCurrentScale() - ZOOM_STEP)));
  }

  setFitMode(mode: 'width' | 'page'): void {
    if (this.destroyed) return;
    this.state.fitMode = mode;
    this.requestRerender();
    this.onStateChange({ ...this.state });
  }

  setSpreadMode(enabled: boolean): void {
    if (this.destroyed || this.state.spreadMode === enabled) return;
    this.state.spreadMode = enabled;
    this.pagesEl.classList.toggle('spread-mode', enabled);
    this.requestRerender();
    this.onStateChange({ ...this.state });
  }

  setCitas(citas: Cita[]): void {
    this.citasPorPagina.clear();
    for (const { pagina, texto } of citas) {
      this.citasPorPagina.set(pagina, [...(this.citasPorPagina.get(pagina) ?? []), texto]);
    }
    for (const pageNum of this.pageCache.keys()) this.pintarCitas(pageNum);
  }

  /** Libera listeners, observers, tareas activas, canvas y el Web Worker. Idempotente. */
  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.carga++;
    this.lifecycleAbort.abort();
    if (this.resizeTimer !== null) {
      window.clearTimeout(this.resizeTimer);
      this.resizeTimer = null;
    }
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    this.descartarDocumento();
    this.eventBus.clear();

    const w = this.worker;
    this.worker = null;
    try {
      w?.destroy();
    } catch {}
    if (this.ownedWorkerPort) {
      try {
        this.ownedWorkerPort.terminate();
      } catch {}
      this.ownedWorkerPort = null;
    }
    if (this.providedWorkerPort) {
      try {
        this.providedWorkerPort.terminate();
      } catch {}
      this.providedWorkerPort = undefined;
    }
  }

  private setState(partial: Partial<ViewerState>) {
    Object.assign(this.state, partial);
    if (!this.destroyed) this.onStateChange({ ...this.state });
  }

  private descartarDocumento() {
    this.cargaAbort?.abort();
    this.cargaAbort = null;
    void this.tarea?.destroy();
    this.tarea = null;
    this.pdfDoc = null;
    this.busqueda?.corte.abort();
    this.busqueda?.fc.setDocument(null as unknown as PDFDocumentProxy);
    this.busqueda = null;
    this.busquedaPromesa = null;
    this.busquedaDoc = null;
    this.findPendiente = null;
    this.placeholdersListos = false;
    this.pendingFirstCanvasCallback = null;
    this.rerenderVersion++;
    this.observer.disconnect();
    for (const cached of this.pageCache.values()) {
      try {
        cached.renderTask?.cancel();
      } catch {}
      cached.highlighter?.disable();
      cached.canvas.width = 0;
      cached.canvas.height = 0;
    }
    this.pageCache.clear();
    this.pageMeta.clear();
    this.citasPorPagina.clear();
    this.pagesEl.replaceChildren();
    this.pagesEl.classList.remove('spread-mode', 'is-zooming');
    this.scrollRoot.scrollTo({ top: 0, behavior: 'auto' });
  }

  private async asegurarBusqueda(doc: PDFDocumentProxy): Promise<Busqueda | null> {
    if (this.busqueda && this.pdfDoc === doc) return this.busqueda;
    if (this.busquedaPromesa && this.busquedaDoc === doc) return this.busquedaPromesa;

    this.busquedaDoc = doc;
    const promesa = (async () => {
      const { EventBus, PDFLinkService, PDFFindController } = await cargarModuloBusqueda();
      if (this.pdfDoc !== doc || this.destroyed) return null;

      const bus = new EventBus();
      const linkService = new PDFLinkService({ eventBus: bus });
      Object.defineProperty(linkService, 'pagesCount', {
        get: () => doc.numPages,
        configurable: true,
      });
      Object.defineProperty(linkService, 'page', {
        get: () => (this.pdfDoc === doc ? this.state.currentPage : 1),
        set: (n: number) => {
          if (this.pdfDoc !== doc || this.destroyed) return;
          const clamped = Math.max(1, Math.min(this.state.totalPages, n));
          this.state.currentPage = clamped;
          this.scrollPageIntoViewIfNeeded(clamped);
          this.onStateChange({ ...this.state });
        },
        configurable: true,
      });
      linkService.setDocument(doc);
      const fc = new PDFFindController({ eventBus: bus, linkService });
      fc.setDocument(doc);

      const corte = new AbortController();
      const { signal } = corte;
      this.eventBus.on('find', (evt: object) => bus.dispatch('find', evt), { signal });
      for (const nombre of ['updatefindmatchescount', 'updatefindcontrolstate']) {
        bus.on(nombre, (evt: object) => this.eventBus.dispatch(nombre, evt), { signal });
      }
      const nueva: Busqueda = { bus, fc, corte };
      this.busqueda = nueva;

      for (const [pageNum, cached] of this.pageCache.entries()) {
        if (!cached.highlighter && cached.textoPagina) {
          const hl = new TextHighlighter(fc, bus, pageNum - 1);
          hl.setTextMapping(cached.textoPagina.divs, cached.textoPagina.strs);
          hl.enable();
          cached.highlighter = hl;
        }
      }
      return nueva;
    })().finally(() => {
      if (this.busquedaPromesa === promesa) {
        this.busquedaPromesa = null;
        this.busquedaDoc = null;
      }
    });

    this.busquedaPromesa = promesa;
    return promesa;
  }

  private async buildPlaceholders(onFirstCanvas?: (pageNum: number) => void) {
    const doc = this.pdfDoc;
    if (!doc) return;
    this.pagesEl.replaceChildren();
    this.pageCache.clear();
    this.pageMeta.clear();
    this.observer.disconnect();
    if (this.state.totalPages === 0) return;

    const medir = async (n: number) => {
      const viewport1 = (await doc.getPage(n)).getViewport({ scale: 1 });
      if (this.pdfDoc === doc && !this.pageMeta.has(n)) {
        this.pageMeta.set(n, { viewport1 });
      }
    };
    const destino = () => Math.max(1, Math.min(this.state.totalPages, this.paginaInicial));
    const inicialMedir = destino();
    await (inicialMedir === 1 ? medir(1) : Promise.all([medir(1), medir(inicialMedir)]));
    while (this.pdfDoc === doc && !this.pageMeta.has(destino())) await medir(destino());
    if (this.pdfDoc !== doc || this.destroyed) return;

    const placeholders: HTMLElement[] = [];
    for (let i = 1; i <= this.state.totalPages; i++) {
      const placeholder = document.createElement('div');
      placeholder.className = 'page-placeholder';
      placeholder.dataset.page = String(i);
      const { width, height } = this.effectiveSize(i);
      placeholder.style.width = `${width}px`;
      placeholder.style.height = `${height}px`;
      placeholders.push(placeholder);
    }
    this.pagesEl.append(...placeholders);
    // Medir DESPUÉS de insertar los placeholders para incluir el ancho de la barra de scroll
    // y evitar que ResizeObserver dispare un rerender inmediato que cancele la página 1.
    this.lastMeasuredWidth = this.scrollRoot.clientWidth;
    this.lastMeasuredHeight = this.scrollRoot.clientHeight;

    this.placeholdersListos = true;
    this.pendingFirstCanvasCallback = onFirstCanvas ?? null;
    const inicial = destino();
    const objetivo = placeholders[inicial - 1];
    if (inicial > 1) {
      this.state.currentPage = inicial;
      this.scrollToElement(objetivo, 'auto');
      this.onStateChange({ ...this.state });
    }

    const ySalto = this.scrollRoot.scrollTop;
    const escucha = new AbortController();
    let activas = false;
    const activarVecinas = () => {
      escucha.abort();
      if (activas || this.pdfDoc !== doc || this.destroyed) return;
      activas = true;
      for (const p of placeholders) this.observer.observe(p);
      this.renderVisiblePlaceholders();
    };
    const alMover = () => {
      const halfH = Math.max(200, this.scrollRoot.clientHeight / 2);
      if (Math.abs(this.scrollRoot.scrollTop - ySalto) > halfH) activarVecinas();
    };
    this.scrollRoot.addEventListener('scroll', alMover, { passive: true, signal: escucha.signal });

    await this.renderPage(inicial, objetivo, activarVecinas).catch((err) =>
      console.error('[visor-pdf]', err),
    );
    activarVecinas();
  }

  private sinMoverVista(cambiar: () => void) {
    this.updateCurrentPageFromScroll();
    const ancla = this.pagesEl.querySelector<HTMLElement>(`[data-page="${this.state.currentPage}"]`);
    const antes = ancla?.getBoundingClientRect().top;
    cambiar();
    if (!ancla || antes === undefined) return;
    const delta = ancla.getBoundingClientRect().top - antes;
    if (delta !== 0) this.scrollRoot.scrollBy({ top: delta, behavior: 'auto' });
  }

  private liberarLejanas() {
    const rootRect = this.scrollRoot.getBoundingClientRect();
    const margen = Math.max(400, rootRect.height * 2);
    for (const pageNum of [...this.pageCache.keys()]) {
      const placeholder = this.pagesEl.querySelector<HTMLElement>(`[data-page="${pageNum}"]`);
      if (!placeholder) continue;
      const rect = placeholder.getBoundingClientRect();
      const relTop = rect.top - rootRect.top;
      const relBottom = rect.bottom - rootRect.top;
      if (relBottom < -margen || relTop > rootRect.height + margen) {
        void this.cleanupPage(pageNum, placeholder);
      }
    }
  }

  private readonly handleIntersection = (entries: IntersectionObserverEntry[]) => {
    if (this.destroyed) return;
    const ultimas = new Map<Element, IntersectionObserverEntry>();
    for (const entry of entries) ultimas.set(entry.target, entry);

    const rootRect = this.scrollRoot.getBoundingClientRect();
    const rootHidden = rootRect.width === 0 && rootRect.height === 0;

    for (const entry of ultimas.values()) {
      const { width, height, top, bottom } = entry.boundingClientRect;
      const relTop = top - rootRect.top;
      const relBottom = bottom - rootRect.top;
      const enVentana = !rootHidden && relBottom > 0 && relTop < rootRect.height;
      if (rootHidden || (width === 0 && height === 0) || (!entry.isIntersecting && enVentana)) {
        this.oculto = true;
        continue;
      }
      if (this.oculto) {
        this.oculto = false;
        this.liberarLejanas();
      }
      const pageNum = Number((entry.target as HTMLElement).dataset.page);
      if (entry.isIntersecting) {
        void this.renderPage(pageNum, entry.target as HTMLElement);
      } else {
        void this.cleanupPage(pageNum, entry.target as HTMLElement);
      }
    }
  };

  private async renderPage(pageNum: number, placeholder: HTMLElement, alPintarCanvas?: () => void) {
    if (this.pageCache.has(pageNum) || this.destroyed) return;

    const doc = this.pdfDoc;
    if (!doc) return;
    const page = await doc.getPage(pageNum).catch(() => null);
    if (!page) return;
    if (this.pdfDoc !== doc || this.pageCache.has(pageNum) || this.destroyed) return;

    if (!this.pageMeta.has(pageNum)) {
      this.pageMeta.set(pageNum, { viewport1: page.getViewport({ scale: 1 }) });
    }

    const scale = this.effectiveScaleForPage(pageNum);
    const viewport = page.getViewport({ scale });
    const dpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
    const backing = computeCanvasBackingSize(viewport.width, viewport.height, dpr, this.maxCanvasPixels);
    const transform: [number, number, number, number, number, number] | undefined =
      backing.effectiveDpr !== 1 ? [backing.effectiveDpr, 0, 0, backing.effectiveDpr, 0, 0] : undefined;

    const canvas = document.createElement('canvas');
    canvas.width = backing.width;
    canvas.height = backing.height;
    canvas.style.width = `${backing.cssWidth}px`;
    canvas.style.height = `${backing.cssHeight}px`;
    canvas.dataset.scale = String(scale);

    const textLayerDiv = document.createElement('div');
    textLayerDiv.className = 'textLayer';
    textLayerDiv.style.width = `${backing.cssWidth}px`;
    textLayerDiv.style.height = `${backing.cssHeight}px`;

    const capaCitas = document.createElement('div');
    capaCitas.className = 'capa-citas';

    this.pageCache.set(pageNum, {
      canvas,
      textLayer: textLayerDiv,
      capaCitas,
      textoPagina: null,
      renderTask: null,
      highlighter: null,
    });
    const isCurrentRender = () => !this.destroyed && this.pageCache.get(pageNum)?.canvas === canvas;

    const task = page.render({ canvas, transform, viewport });
    task.onContinue = cederHilo;
    this.pageCache.get(pageNum)!.renderTask = task;
    try {
      await task.promise;
    } catch (err: any) {
      if (err?.name !== 'RenderingCancelledException' && this.pdfDoc === doc && !this.destroyed) {
        console.error('[visor-pdf] render falló:', err);
      }
      return;
    }
    if (!isCurrentRender()) return;

    if (
      placeholder.style.width !== `${backing.cssWidth}px` ||
      placeholder.style.height !== `${backing.cssHeight}px`
    ) {
      this.sinMoverVista(() => {
        placeholder.style.width = `${backing.cssWidth}px`;
        placeholder.style.height = `${backing.cssHeight}px`;
      });
    }

    placeholder.replaceChildren();
    placeholder.style.setProperty('--total-scale-factor', String(scale));
    placeholder.append(canvas, capaCitas, textLayerDiv);
    if (this.pendingFirstCanvasCallback) {
      const cb = this.pendingFirstCanvasCallback;
      this.pendingFirstCanvasCallback = null;
      cb(pageNum);
    }
    alPintarCanvas?.();

    let textContent: Awaited<ReturnType<PDFPageProxy['getTextContent']>>;
    let tl: TextLayer;
    try {
      textContent = await page.getTextContent();
      if (!isCurrentRender()) return;
      tl = new TextLayer({ textContentSource: textContent, container: textLayerDiv, viewport });
      await tl.render();
    } catch (err) {
      if (this.pdfDoc === doc && !this.destroyed) console.error('[visor-pdf]', err);
      return;
    }

    if (!isCurrentRender()) return;
    const cache = this.pageCache.get(pageNum);
    if (!cache) return;
    cache.textoPagina = {
      items: textContent.items.flatMap((i) => ('str' in i ? [{ str: i.str, hasEOL: i.hasEOL }] : [])),
      divs: tl.textDivs,
      strs: tl.textContentItemsStr,
    };
    this.pintarCitas(pageNum);
    if (this.busqueda && this.pdfDoc === doc) {
      const hl = new TextHighlighter(this.busqueda.fc, this.busqueda.bus, pageNum - 1);
      hl.setTextMapping(tl.textDivs, tl.textContentItemsStr);
      hl.enable();
      cache.highlighter = hl;
    }
  }

  private async cleanupPage(pageNum: number, placeholder: HTMLElement) {
    const cached = this.pageCache.get(pageNum);
    if (!cached) return;

    try {
      cached.renderTask?.cancel();
    } catch {}
    cached.highlighter?.disable();

    this.pageCache.delete(pageNum);
    cached.canvas.width = 0;
    cached.canvas.height = 0;
    cached.canvas.remove();
    cached.capaCitas.remove();
    cached.textLayer.remove();

    const { width, height } = this.effectiveSize(pageNum);
    placeholder.style.width = `${width}px`;
    placeholder.style.height = `${height}px`;
    placeholder.replaceChildren();

    const doc = this.pdfDoc;
    try {
      const page = await doc?.getPage(pageNum);
      if (this.pdfDoc === doc && !this.pageCache.has(pageNum)) page?.cleanup();
    } catch {}
  }

  private effectiveScaleForPage(pageNum: number): number {
    const meta = this.pageMeta.get(pageNum) ?? this.pageMeta.get(1);
    if (!meta) return this.state.scale;
    const vp1 = meta.viewport1;

    const rawW = this.scrollRoot.clientWidth || 640;
    const rawH = this.scrollRoot.clientHeight || 600;
    const isSpreadPage = this.state.spreadMode && pageNum !== 1;
    const usableWidth = isSpreadPage
      ? Math.max(160, Math.floor((rawW - 64) / 2))
      : Math.max(200, rawW - 32);

    if (this.state.fitMode === 'width') return usableWidth / vp1.width;
    if (this.state.fitMode === 'page') {
      const scaleW = usableWidth / vp1.width;
      const scaleH = Math.max(200, rawH - 88) / vp1.height;
      return Math.min(scaleW, scaleH);
    }
    return this.state.scale;
  }

  private effectiveSize(pageNum: number): { width: number; height: number } {
    const meta = this.pageMeta.get(pageNum) ?? this.pageMeta.get(1);
    if (!meta) return { width: 600, height: 800 };

    const vp1 = meta.viewport1;
    const scale = this.effectiveScaleForPage(pageNum);
    return {
      width: Math.max(1, Math.floor(vp1.width * scale)),
      height: Math.max(1, Math.floor(vp1.height * scale)),
    };
  }

  private requestRerender() {
    if (this.rerenderPromise) {
      this.rerenderQueued = true;
      return;
    }

    this.rerenderPromise = (async () => {
      do {
        this.rerenderQueued = false;
        await this.rerenderAll();
      } while (this.rerenderQueued && !this.destroyed);
    })().finally(() => {
      this.rerenderPromise = null;
    });
  }

  private async rerenderAll() {
    if (!this.pdfDoc || this.destroyed) return;

    const version = ++this.rerenderVersion;
    this.updateCurrentPageFromScroll();
    const scrollAnchor = this.captureScrollAnchor();
    this.pagesEl.classList.add('is-zooming');

    for (const cached of this.pageCache.values()) {
      try {
        cached.renderTask?.cancel();
      } catch {}
      cached.highlighter?.disable();
      cached.textLayer.style.display = 'none';
      cached.capaCitas.style.display = 'none';
    }
    this.pageCache.clear();

    if (version !== this.rerenderVersion || this.destroyed) {
      this.pagesEl.classList.remove('is-zooming');
      return;
    }

    const placeholders = this.pagesEl.querySelectorAll<HTMLElement>('.page-placeholder');
    const zoomAnimations: ZoomAnimation[] = [];

    for (const p of placeholders) {
      const pageNum = Number(p.dataset.page);
      const { width, height } = this.effectiveSize(pageNum);

      const staleCanvas = p.querySelector<HTMLCanvasElement>('canvas');
      if (staleCanvas) {
        const oldRect = staleCanvas.getBoundingClientRect();
        const oldWidth = oldRect.width || parseFloat(staleCanvas.style.width);
        const oldHeight = oldRect.height || parseFloat(staleCanvas.style.height);

        if (oldWidth > 0 && oldHeight > 0) {
          staleCanvas.classList.add('stale-render');
          staleCanvas.style.width = `${oldWidth}px`;
          staleCanvas.style.height = `${oldHeight}px`;
          staleCanvas.style.transform = 'scale(1)';
          zoomAnimations.push({
            canvas: staleCanvas,
            scaleX: width / oldWidth,
            scaleY: height / oldHeight,
          });
        }
      }

      p.style.width = `${width}px`;
      p.style.height = `${height}px`;
    }

    this.restoreScrollAnchor(scrollAnchor);

    requestAnimationFrame(() => {
      if (version !== this.rerenderVersion || this.destroyed) return;
      for (const animation of zoomAnimations) {
        animation.canvas.style.transform = `scale(${animation.scaleX}, ${animation.scaleY})`;
      }
    });

    this.observer.disconnect();
    for (const p of placeholders) this.observer.observe(p);
    this.renderVisiblePlaceholders();
    this.checkAutoSpread();
    window.setTimeout(() => {
      if (version === this.rerenderVersion && !this.destroyed) {
        this.pagesEl.classList.remove('is-zooming');
      }
    }, 180);
  }

  private pintarCitas(pageNum: number) {
    const cached = this.pageCache.get(pageNum);
    if (!cached?.textoPagina) return;
    const { items, divs } = cached.textoPagina;
    const capa = cached.capaCitas;
    capa.replaceChildren();
    const origen = capa.getBoundingClientRect();

    for (const texto of this.citasPorPagina.get(pageNum) ?? []) {
      const tramo = ubicarFragmento(items, texto);
      if (!tramo) continue;
      const rango = document.createRange();
      rango.setStart(...puntoEnTexto(divs[tramo.desde.item], tramo.desde.offset));
      rango.setEnd(...puntoEnTexto(divs[tramo.hasta.item], tramo.hasta.offset));
      for (const r of unirPorLinea([...rango.getClientRects()])) {
        const marca = document.createElement('div');
        marca.style.left = `${r.left - origen.left}px`;
        marca.style.top = `${r.top - origen.top}px`;
        marca.style.width = `${r.right - r.left}px`;
        marca.style.height = `${r.bottom - r.top}px`;
        capa.append(marca);
      }
    }
  }

  private scrollPageIntoViewIfNeeded(pageNum: number) {
    const placeholder = this.pagesEl.querySelector<HTMLElement>(`[data-page="${pageNum}"]`);
    if (!placeholder) return;

    const rootRect = this.scrollRoot.getBoundingClientRect();
    const rect = placeholder.getBoundingClientRect();
    if (isPageInViewport({ top: rect.top - rootRect.top, bottom: rect.bottom - rootRect.top }, rootRect.height)) {
      return;
    }

    this.scrollToElement(placeholder, 'auto');
  }

  private scrollToElement(el: HTMLElement, behavior: ScrollBehavior) {
    const rootRect = this.scrollRoot.getBoundingClientRect();
    const elRect = el.getBoundingClientRect();
    const elTop = elRect.top - rootRect.top + this.scrollRoot.scrollTop;
    const offset = 68;
    this.scrollRoot.scrollTo({ top: Math.max(0, elTop - offset), behavior });
  }

  private readonly updateCurrentPageFromScroll = () => {
    if (!this.state.totalPages || this.destroyed) return;
    const placeholders = this.pagesEl.querySelectorAll<HTMLElement>('.page-placeholder');
    const rootRect = this.scrollRoot.getBoundingClientRect();
    const viewMid = rootRect.top + rootRect.height / 2;

    for (const p of placeholders) {
      const { top, bottom } = p.getBoundingClientRect();
      if (top <= viewMid && bottom > viewMid) {
        const pageNum = Number(p.dataset.page);
        if (pageNum !== this.state.currentPage) {
          this.state.currentPage = pageNum;
          this.onStateChange({ ...this.state });
        }
        return;
      }
    }
  };

  private captureScrollAnchor(): ScrollAnchor | null {
    const pageNum = this.state.currentPage;
    const placeholder = this.pagesEl.querySelector<HTMLElement>(`[data-page="${pageNum}"]`);
    if (!placeholder) return null;

    const rootRect = this.scrollRoot.getBoundingClientRect();
    const rect = placeholder.getBoundingClientRect();
    if (rect.height <= 0) return null;

    const viewportMid = rootRect.top + rootRect.height / 2;
    const ratio = (viewportMid - rect.top) / rect.height;

    return {
      pageNum,
      ratioFromViewportMid: Math.max(0, Math.min(1, ratio)),
    };
  }

  private restoreScrollAnchor(anchor: ScrollAnchor | null) {
    if (!anchor) return;

    const placeholder = this.pagesEl.querySelector<HTMLElement>(`[data-page="${anchor.pageNum}"]`);
    if (!placeholder) return;

    const rootRect = this.scrollRoot.getBoundingClientRect();
    const rect = placeholder.getBoundingClientRect();
    const pageTop = this.scrollRoot.scrollTop + (rect.top - rootRect.top);
    const targetTop = pageTop + rect.height * anchor.ratioFromViewportMid - rootRect.height / 2;
    const maxScroll = Math.max(0, this.scrollRoot.scrollHeight - this.scrollRoot.clientHeight);

    this.scrollRoot.scrollTo({
      top: Math.max(0, Math.min(maxScroll, targetTop)),
      behavior: 'auto',
    });
  }

  private checkAutoSpread() {
    if (this.state.fitMode !== 'none') return;
    const meta = this.pageMeta.get(1);
    if (!meta) return;
    const pageW = Math.floor(meta.viewport1.width * this.state.scale);
    const twoFit = pageW * 2 + 64 <= this.scrollRoot.clientWidth - 32;
    if (twoFit === this.state.spreadMode) return;
    this.state.spreadMode = twoFit;
    this.pagesEl.classList.toggle('spread-mode', twoFit);
    this.onStateChange({ ...this.state });
  }

  private renderVisiblePlaceholders() {
    const rootRect = this.scrollRoot.getBoundingClientRect();
    const threshold = Math.max(600, rootRect.height * 2);
    this.pagesEl.querySelectorAll<HTMLElement>('.page-placeholder').forEach((p) => {
      const rect = p.getBoundingClientRect();
      const relTop = rect.top - rootRect.top;
      const relBottom = rect.bottom - rootRect.top;
      if (relTop < threshold && relBottom > -threshold) {
        void this.renderPage(Number(p.dataset.page!), p);
      }
    });
  }
}
