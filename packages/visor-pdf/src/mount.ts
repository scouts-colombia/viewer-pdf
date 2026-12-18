import type { PDFDocumentProxy } from 'pdfjs-dist';
import { PdfVisorEngine, type LoadDocumentOptions, type ViewerState } from './engine.ts';
import type { Cita } from './mensajes.ts';

export type VisorTema = 'institucional' | 'zulu';
export type VisorMode = 'inline' | 'page';

export interface MountVisorPdfOptions {
  /** URL inicial del PDF a cargar (opcional; si se omite, el visor queda en espera). */
  fileUrl?: string | URL;
  /** Página inicial (1-based). */
  initialPage?: number;
  /** Tamaño conocido del PDF en bytes (optimiza estrategia GET vs Range). */
  fileSizeBytes?: number;
  /** Carpeta base donde se sirven pdf.worker.min.mjs, cmaps/, standard_fonts/ y wasm/. */
  assetBaseUrl?: string;
  /** Worker pre-creado por la página anfitriona para arrancar en paralelo. */
  workerPort?: Worker;
  /** Tema visual: 'institucional' (Scouts web) o 'zulu' (crema/morado). */
  tema?: VisorTema;
  /** 'inline' (embebido en página anfitriona) o 'page' (viewer.cdnscout.org pantalla completa). */
  mode?: VisorMode;
  /** Etiqueta accesible para el documento. */
  ariaLabel?: string;
  /** Mostrar botón de pantalla completa en la barra de herramientas. */
  showFullscreenButton?: boolean;
  /** URL de respaldo mostrada si falla la carga del PDF. */
  fallbackUrl?: string;
  /** Texto del enlace de respaldo en la pantalla de error. */
  fallbackLabel?: string;
  /** Límite máximo de píxeles por canvas (override de protección iOS/móvil). */
  maxCanvasPixels?: number;
  /** Callback al abrir el documento (antes de pintar páginas). */
  onDocumentReady?: (info: { numPages: number }) => void;
  /** Callback al pintar el primer canvas visible. */
  onFirstPageRendered?: (info: { pageNum: number; durationMs: number }) => void;
  /** Callback cuando cambia el estado del visor. */
  onStateChange?: (state: ViewerState) => void;
  /** Callback ante error al cargar el documento o un rango posterior. */
  onError?: (err: Error, phase: 'load' | 'range') => void;
  /** Callback si PDF.js no pudo usar Web Worker real y cayó al hilo principal. */
  onFallbackWorker?: () => void;
  /** Callback al pulsar Escape sin búsqueda ni pantalla completa activa (usado por iframe Zulú). */
  onEscape?: () => void;
  /** Callback al entrar o salir de pantalla completa / pseudo-pantalla completa. */
  onFullscreenChange?: (active: boolean) => void;
}

export interface VisorPdfHandle {
  loadDocument(url: string | URL, options?: Omit<LoadDocumentOptions, 'onFatalRangeError'>): Promise<void>;
  setCitas(citas: Cita[]): void;
  goToPage(pageNum: number, behavior?: ScrollBehavior): void;
  setTema(tema: VisorTema): void;
  showError(message: string, fallbackUrl?: string): void;
  clearError(): void;
  setLoading(loading: boolean): void;
  openFullscreen(): Promise<void>;
  exitFullscreen(): Promise<void>;
  getState(): Readonly<ViewerState>;
  destroy(): void;
}

interface OutlineItem {
  title: string;
  dest: string | unknown[] | null;
  items: OutlineItem[];
}

const WHEEL_ZOOM_THRESHOLD = 80;

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target instanceof HTMLInputElement) return true;
  if (target instanceof HTMLTextAreaElement) return true;
  if (target instanceof HTMLSelectElement) return true;
  return target.isContentEditable;
}

function isIphoneSafari(): boolean {
  if (typeof navigator === 'undefined') return false;
  return /iPhone|iPod/i.test(navigator.userAgent);
}

function createVisorMarkup(ariaLabel: string, showFullscreenButton: boolean): string {
  const fsBtn = showFullscreenButton
    ? `
      <button type="button" data-visor-el="btn-fullscreen" class="sc-icon-btn" title="Pantalla completa" aria-label="Pantalla completa" aria-pressed="false">
        <svg class="sc-icon-fs-enter" width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <path d="M2.5 6V2.5H6M10 2.5h3.5V6M13.5 10v3.5H10M6 13.5H2.5V10" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>
        </svg>
        <svg class="sc-icon-fs-exit" width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <path d="M6 2.5V6H2.5M13.5 6H10V2.5M10 13.5V10h3.5M2.5 10H6v3.5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>
        </svg>
      </button>`
    : '';

  return `
    <div class="sc-visor-loader" data-visor-el="loader">
      <div class="sc-spinner"></div>
      <p>Cargando documento…</p>
    </div>

    <div class="sc-visor-error" data-visor-el="error-screen" role="alert">
      <div class="sc-error-card sc-surface-glass">
        <svg width="40" height="40" viewBox="0 0 40 40" fill="none" aria-hidden="true">
          <circle cx="20" cy="20" r="18" stroke="currentColor" stroke-width="2" stroke-opacity="0.3"/>
          <path d="M20 12v10M20 27v1" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>
        </svg>
        <p data-visor-el="error-msg">No se pudo cargar el documento.</p>
        <a data-visor-el="error-fallback" class="sc-error-link" target="_blank" rel="noopener noreferrer" hidden></a>
      </div>
    </div>

    <div class="sc-surface-glass sc-toolbar" data-visor-el="toolbar" role="toolbar" aria-label="Controles del visor">
      <div class="sc-toolbar-group">
        <button type="button" data-visor-el="btn-prev" class="sc-icon-btn" title="Página anterior (←)" aria-label="Página anterior">
          <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <path d="M10 3L5 8l5 5" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"/>
          </svg>
        </button>
        <input data-visor-el="page-input" class="sc-page-input" type="text" inputmode="numeric" value="1" aria-label="Página actual" />
        <span class="sc-page-sep">/ <span data-visor-el="page-total">0</span></span>
        <button type="button" data-visor-el="btn-next" class="sc-icon-btn" title="Página siguiente (→)" aria-label="Página siguiente">
          <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <path d="M6 3l5 5-5 5" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"/>
          </svg>
        </button>
      </div>

      <div class="sc-toolbar-divider"></div>

      <div class="sc-toolbar-group">
        <button type="button" data-visor-el="btn-zoom-out" class="sc-icon-btn" title="Reducir zoom (−)" aria-label="Reducir zoom">
          <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <path d="M3 8h10" stroke="currentColor" stroke-width="1.75" stroke-linecap="round"/>
          </svg>
        </button>
        <span data-visor-el="zoom-display" class="sc-zoom-chip" aria-live="polite">Ancho</span>
        <button type="button" data-visor-el="btn-zoom-in" class="sc-icon-btn" title="Aumentar zoom (+)" aria-label="Aumentar zoom">
          <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <path d="M8 3v10M3 8h10" stroke="currentColor" stroke-width="1.75" stroke-linecap="round"/>
          </svg>
        </button>
        <button type="button" data-visor-el="btn-fit-width" class="sc-icon-btn" title="Ajustar a ancho" aria-label="Ajustar a ancho">
          <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <path d="M2 8h12M2 8l3-3M2 8l3 3M14 8l-3-3M14 8l-3 3" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>
          </svg>
        </button>
        <button type="button" data-visor-el="btn-fit-page" class="sc-icon-btn" title="Ajustar a página" aria-label="Ajustar a página completa">
          <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <rect x="3" y="2" width="10" height="12" rx="1" stroke="currentColor" stroke-width="1.5"/>
            <path d="M5.5 5.5h5M5.5 8h5M5.5 10.5h3" stroke="currentColor" stroke-width="1.25" stroke-linecap="round"/>
          </svg>
        </button>
        <button type="button" data-visor-el="btn-spread" class="sc-icon-btn" title="Vista doble página" aria-label="Vista doble página">
          <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <rect x="1" y="2" width="6" height="12" rx="1" stroke="currentColor" stroke-width="1.5"/>
            <rect x="9" y="2" width="6" height="12" rx="1" stroke="currentColor" stroke-width="1.5"/>
          </svg>
        </button>
      </div>

      <div class="sc-toolbar-divider"></div>

      <div class="sc-toolbar-group">
        <button type="button" data-visor-el="btn-search" class="sc-icon-btn" title="Buscar (Ctrl+F)" aria-label="Buscar en el documento">
          <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <circle cx="6.5" cy="6.5" r="4" stroke="currentColor" stroke-width="1.5"/>
            <path d="M9.5 9.5l3 3" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>
          </svg>
        </button>
        <button type="button" data-visor-el="btn-outline" class="sc-icon-btn" title="Índice del documento" aria-label="Mostrar índice">
          <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <path d="M3 4h10M3 8h7M3 12h8" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>
          </svg>
        </button>
        ${fsBtn}
      </div>

      <div class="sc-search-bar" role="search">
        <div class="sc-search-input-wrap">
          <svg class="sc-search-icon" width="13" height="13" viewBox="0 0 13 13" fill="none" aria-hidden="true">
            <circle cx="5.5" cy="5.5" r="3.5" stroke="currentColor" stroke-width="1.25"/>
            <path d="M8 8l2.5 2.5" stroke="currentColor" stroke-width="1.25" stroke-linecap="round"/>
          </svg>
          <input data-visor-el="search-input" class="sc-search-input" type="text" placeholder="Buscar en el documento…" autocomplete="off" spellcheck="false" />
          <span data-visor-el="search-counter" class="sc-search-counter" aria-live="polite"></span>
        </div>
        <button type="button" data-visor-el="btn-search-prev" class="sc-icon-btn" title="Resultado anterior" aria-label="Resultado anterior">
          <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">
            <path d="M2 8l4-4 4 4" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>
          </svg>
        </button>
        <button type="button" data-visor-el="btn-search-next" class="sc-icon-btn" title="Resultado siguiente" aria-label="Resultado siguiente">
          <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">
            <path d="M2 4l4 4 4-4" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>
          </svg>
        </button>
        <button type="button" data-visor-el="btn-search-close" class="sc-icon-btn sc-close-btn" title="Cerrar búsqueda (Esc)" aria-label="Cerrar búsqueda">
          <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">
            <path d="M2 2l8 8M10 2L2 10" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>
          </svg>
        </button>
      </div>
    </div>

    <aside data-visor-el="outline-panel" class="sc-surface-glass sc-outline-panel" aria-label="Índice del documento">
      <div class="sc-outline-header">
        <span class="sc-outline-title">Índice</span>
        <button type="button" class="sc-icon-btn sc-close-btn" data-visor-el="btn-outline-close" aria-label="Cerrar índice">
          <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">
            <path d="M2 2l8 8M10 2L2 10" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>
          </svg>
        </button>
      </div>
      <div data-visor-el="outline-list" class="sc-outline-scroll"></div>
    </aside>

    <div data-visor-el="scroll-root" class="sc-visor-scroll" role="region" aria-label="${ariaLabel.replace(/"/g, '&quot;')}">
      <div data-visor-el="pages" class="sc-visor-pages"></div>
    </div>
  `;
}

function buildOutlineTree(
  items: OutlineItem[],
  pdfDoc: PDFDocumentProxy,
  onNavigate: (pageNum: number) => void,
): HTMLElement {
  const ul = document.createElement('ul');
  ul.className = 'sc-outline-list';

  for (const item of items) {
    const li = document.createElement('li');
    li.className = 'sc-outline-item';

    const row = document.createElement('div');
    row.className = 'sc-outline-row';

    if (item.items?.length) {
      const chevron = document.createElement('span');
      chevron.className = 'sc-outline-chevron';
      chevron.innerHTML = `<svg width="10" height="10" viewBox="0 0 10 10" fill="none" aria-hidden="true">
        <path d="M3 2l4 3-4 3" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>
      </svg>`;
      row.appendChild(chevron);

      chevron.addEventListener('click', (e) => {
        e.stopPropagation();
        li.classList.toggle('open');
      });
    } else {
      const spacer = document.createElement('span');
      spacer.className = 'sc-outline-spacer';
      row.appendChild(spacer);
    }

    const label = document.createElement('span');
    label.className = 'sc-outline-label';
    label.textContent = item.title || '(sin título)';
    row.appendChild(label);

    row.addEventListener('click', async () => {
      if (!item.dest) return;
      try {
        const rawDest =
          typeof item.dest === 'string' ? await pdfDoc.getDestination(item.dest) : item.dest;
        if (rawDest && Array.isArray(rawDest)) {
          const ref = rawDest[0] as { num: number; gen: number };
          const pageIndex = await pdfDoc.getPageIndex(ref);
          onNavigate(pageIndex + 1);
        }
      } catch {
        // Destino no resoluble en este PDF.
      }
    });

    li.appendChild(row);
    if (item.items?.length) {
      li.appendChild(buildOutlineTree(item.items, pdfDoc, onNavigate));
    }
    ul.appendChild(li);
  }

  return ul;
}

export function mountVisorPdf(container: HTMLElement, options: MountVisorPdfOptions = {}): VisorPdfHandle {
  const mode: VisorMode = options.mode ?? 'inline';
  const showFullscreenButton = options.showFullscreenButton ?? mode === 'inline';
  const ariaLabel = options.ariaLabel ?? 'Documento PDF';
  const fallbackLabel = options.fallbackLabel ?? 'Abrir documento directamente';

  const root = document.createElement('div');
  root.className = 'sc-visor-pdf';
  root.tabIndex = -1;
  if (options.tema === 'zulu') root.dataset.tema = 'zulu';
  root.innerHTML = createVisorMarkup(ariaLabel, showFullscreenButton);
  container.replaceChildren(root);

  const q = <T extends HTMLElement>(name: string): T => {
    const el = root.querySelector<T>(`[data-visor-el="${name}"]`);
    if (!el) throw new Error(`[visor-pdf] Falta elemento interno ${name}`);
    return el;
  };
  const qOpt = <T extends HTMLElement>(name: string): T | null =>
    root.querySelector<T>(`[data-visor-el="${name}"]`);

  const loader = q<HTMLElement>('loader');
  const errorScreen = q<HTMLElement>('error-screen');
  const errorMsg = q<HTMLElement>('error-msg');
  const errorFallback = q<HTMLAnchorElement>('error-fallback');
  const toolbar = q<HTMLElement>('toolbar');
  const btnPrev = q<HTMLButtonElement>('btn-prev');
  const btnNext = q<HTMLButtonElement>('btn-next');
  const pageInput = q<HTMLInputElement>('page-input');
  const pageTotal = q<HTMLElement>('page-total');
  const zoomDisplay = q<HTMLElement>('zoom-display');
  const btnZoomOut = q<HTMLButtonElement>('btn-zoom-out');
  const btnZoomIn = q<HTMLButtonElement>('btn-zoom-in');
  const btnFitWidth = q<HTMLButtonElement>('btn-fit-width');
  const btnFitPage = q<HTMLButtonElement>('btn-fit-page');
  const btnSpread = q<HTMLButtonElement>('btn-spread');
  const btnSearch = q<HTMLButtonElement>('btn-search');
  const btnOutline = q<HTMLButtonElement>('btn-outline');
  const btnFullscreen = qOpt<HTMLButtonElement>('btn-fullscreen');
  const searchInput = q<HTMLInputElement>('search-input');
  const searchCounter = q<HTMLElement>('search-counter');
  const btnSearchPrev = q<HTMLButtonElement>('btn-search-prev');
  const btnSearchNext = q<HTMLButtonElement>('btn-search-next');
  const btnSearchClose = q<HTMLButtonElement>('btn-search-close');
  const outlinePanel = q<HTMLElement>('outline-panel');
  const btnOutlineClose = q<HTMLButtonElement>('btn-outline-close');
  const outlineList = q<HTMLElement>('outline-list');
  const scrollRoot = q<HTMLElement>('scroll-root');
  const pagesEl = q<HTMLElement>('pages');

  const abortCtrl = new AbortController();
  const { signal } = abortCtrl;

  let destroyed = false;
  let searchOpen = false;
  let currentQuery = '';
  let wheelZoomDelta = 0;
  let outlineLoadedDoc: PDFDocumentProxy | null = null;
  let pseudoFullscreen = false;
  let pushedFullscreenHistory = false;
  let savedBodyOverflow = '';
  let currentFallbackUrl = options.fallbackUrl;

  const updateToolbar = (state: ViewerState) => {
    if (document.activeElement !== pageInput) {
      pageInput.value = String(state.currentPage);
    }
    pageTotal.textContent = String(state.totalPages);
    btnPrev.disabled = state.currentPage <= 1;
    btnNext.disabled = state.currentPage >= state.totalPages;

    if (state.fitMode === 'width') {
      zoomDisplay.textContent = 'Ancho';
    } else if (state.fitMode === 'page') {
      zoomDisplay.textContent = 'Página';
    } else {
      zoomDisplay.textContent = `${Math.round(state.scale * 100)}%`;
    }

    btnFitWidth.classList.toggle('active', state.fitMode === 'width');
    btnFitPage.classList.toggle('active', state.fitMode === 'page');
    btnSpread.classList.toggle('active', state.spreadMode);
    loader.style.display = state.loading ? 'flex' : 'none';
  };

  const engine = new PdfVisorEngine({
    scrollRoot,
    pagesEl,
    assetBaseUrl: options.assetBaseUrl,
    workerPort: options.workerPort,
    maxCanvasPixels: options.maxCanvasPixels,
    onFallbackWorker: options.onFallbackWorker,
    onStateChange: (state) => {
      updateToolbar(state);
      options.onStateChange?.(state);
    },
  });

  // Arranca el worker inmediatamente para que compile mientras se descarga el PDF o el visor espera.
  engine.iniciarWorker();

  const dispatchFind = (type: string, findNext = true) => {
    engine.eventBus.dispatch('find', {
      source: root,
      type,
      query: currentQuery,
      phraseSearch: true,
      caseSensitive: false,
      matchDiacritics: false,
      entireWord: false,
      highlightAll: true,
      findPrevious: !findNext,
    });
  };

  const openSearch = () => {
    searchOpen = true;
    engine.prepararBusqueda();
    toolbar.classList.add('search-open');
    searchInput.focus();
    searchInput.select();
  };

  const closeSearch = () => {
    searchOpen = false;
    toolbar.classList.remove('search-open');
    searchInput.value = '';
    currentQuery = '';
    searchCounter.textContent = '';
    searchCounter.style.display = 'none';
    engine.eventBus.dispatch('find', { source: root, type: '', query: '', highlightAll: false });
  };

  const showError = (msg: string, fallbackUrl?: string) => {
    loader.style.display = 'none';
    errorScreen.style.display = 'flex';
    errorMsg.textContent = msg;
    const href = fallbackUrl ?? currentFallbackUrl;
    if (href) {
      errorFallback.href = href;
      errorFallback.textContent = fallbackLabel;
      errorFallback.hidden = false;
    } else {
      errorFallback.hidden = true;
    }
  };

  const clearError = () => {
    errorScreen.style.display = 'none';
  };

  const isFullscreenActive = () =>
    pseudoFullscreen || document.fullscreenElement === root || (document as any).webkitFullscreenElement === root;

  const syncFullscreenUi = () => {
    const active = isFullscreenActive();
    root.classList.toggle('is-fullscreen', active);
    root.classList.toggle('is-pseudo-fullscreen', pseudoFullscreen);
    if (btnFullscreen) {
      btnFullscreen.setAttribute('aria-pressed', String(active));
      btnFullscreen.title = active ? 'Salir de pantalla completa (Esc)' : 'Pantalla completa';
      btnFullscreen.setAttribute(
        'aria-label',
        active ? 'Salir de pantalla completa' : 'Pantalla completa',
      );
    }
    options.onFullscreenChange?.(active);
  };

  const enterPseudoFullscreen = () => {
    if (pseudoFullscreen) return;
    pseudoFullscreen = true;
    savedBodyOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    try {
      window.history.pushState({ scVisorFullscreen: true }, '');
      pushedFullscreenHistory = true;
    } catch {
      pushedFullscreenHistory = false;
    }
    syncFullscreenUi();
    root.focus({ preventScroll: true });
  };

  const leavePseudoFullscreen = (fromPopState = false) => {
    if (!pseudoFullscreen) return;
    pseudoFullscreen = false;
    document.body.style.overflow = savedBodyOverflow;
    const shouldPop = pushedFullscreenHistory && !fromPopState;
    pushedFullscreenHistory = false;
    syncFullscreenUi();
    if (shouldPop) {
      try {
        window.history.back();
      } catch {}
    }
  };

  const openFullscreen = async () => {
    if (destroyed || isFullscreenActive()) return;
    const nativeReq =
      !isIphoneSafari() &&
      (root.requestFullscreen?.bind(root) || (root as any).webkitRequestFullscreen?.bind(root));
    if (nativeReq) {
      try {
        await nativeReq();
        syncFullscreenUi();
        return;
      } catch {
        // Si el navegador rechaza Fullscreen API, cae a pseudo-pantalla completa CSS.
      }
    }
    enterPseudoFullscreen();
  };

  const exitFullscreen = async () => {
    if (destroyed) return;
    if (pseudoFullscreen) {
      leavePseudoFullscreen(false);
      return;
    }
    if (document.fullscreenElement === root && document.exitFullscreen) {
      try {
        await document.exitFullscreen();
      } catch {}
    } else if ((document as any).webkitFullscreenElement === root && (document as any).webkitExitFullscreen) {
      try {
        await (document as any).webkitExitFullscreen();
      } catch {}
    }
    syncFullscreenUi();
  };

  // Carga el índice (outline) bajo demanda la primera vez que se abre el panel.
  const ensureOutlineLoaded = async () => {
    const doc = engine.getPdfDocument();
    if (!doc || outlineLoadedDoc === doc) return;
    outlineLoadedDoc = doc;
    outlineList.innerHTML = '<p class="sc-outline-empty">Cargando índice…</p>';

    const outline = (await doc.getOutline().catch(() => null)) as OutlineItem[] | null;
    if (destroyed || engine.getPdfDocument() !== doc) return;

    outlineList.replaceChildren();
    if (!outline || outline.length === 0) {
      const empty = document.createElement('p');
      empty.className = 'sc-outline-empty';
      empty.textContent = 'Este documento no tiene índice.';
      outlineList.appendChild(empty);
      return;
    }

    outlineList.appendChild(
      buildOutlineTree(outline, doc, (pageNum) => {
        engine.goToPage(pageNum);
      }),
    );
  };

  // Eventos de barra de herramientas
  btnPrev.addEventListener('click', () => engine.goToPage(engine.getState().currentPage - 1), { signal });
  btnNext.addEventListener('click', () => engine.goToPage(engine.getState().currentPage + 1), { signal });
  pageInput.addEventListener(
    'change',
    () => {
      const val = parseInt(pageInput.value, 10);
      if (!Number.isNaN(val)) engine.goToPage(val);
    },
    { signal },
  );
  pageInput.addEventListener(
    'keydown',
    (e) => {
      if (e.key === 'Enter') pageInput.blur();
    },
    { signal },
  );

  btnZoomOut.addEventListener('click', () => engine.zoomOut(), { signal });
  btnZoomIn.addEventListener('click', () => engine.zoomIn(), { signal });
  btnFitWidth.addEventListener('click', () => engine.setFitMode('width'), { signal });
  btnFitPage.addEventListener('click', () => engine.setFitMode('page'), { signal });
  btnSpread.addEventListener('click', () => engine.setSpreadMode(!engine.getState().spreadMode), { signal });

  btnSearch.addEventListener('click', openSearch, { signal });
  btnOutline.addEventListener(
    'click',
    () => {
      const nowOpen = outlinePanel.classList.toggle('open');
      if (nowOpen) void ensureOutlineLoaded();
    },
    { signal },
  );
  btnOutlineClose.addEventListener('click', () => outlinePanel.classList.remove('open'), { signal });
  btnFullscreen?.addEventListener(
    'click',
    () => {
      if (isFullscreenActive()) {
        void exitFullscreen();
      } else {
        void openFullscreen();
      }
    },
    { signal },
  );

  // Eventos de búsqueda
  searchInput.addEventListener(
    'input',
    () => {
      currentQuery = searchInput.value;
      dispatchFind('');
    },
    { signal },
  );
  searchInput.addEventListener(
    'keydown',
    (e) => {
      if (e.key === 'Enter') {
        dispatchFind('again', !e.shiftKey);
        e.preventDefault();
      }
      if (e.key === 'Escape') {
        e.stopPropagation();
        closeSearch();
      }
    },
    { signal },
  );
  btnSearchPrev.addEventListener('click', () => dispatchFind('again', false), { signal });
  btnSearchNext.addEventListener('click', () => dispatchFind('again', true), { signal });
  btnSearchClose.addEventListener('click', closeSearch, { signal });

  const updateSearchCounter = ({ matchesCount }: { matchesCount: { current: number; total: number } }) => {
    const { current, total } = matchesCount;
    searchCounter.textContent = total > 0 ? `${current} / ${total}` : '';
    searchCounter.style.display = total > 0 ? 'inline' : 'none';
  };
  engine.eventBus.on('updatefindmatchescount', updateSearchCounter, { signal });
  engine.eventBus.on(
    'updatefindcontrolstate',
    ({ state, matchesCount }: { state: number; matchesCount: { current: number; total: number } }) => {
      updateSearchCounter({ matchesCount });
      if (state === 1) {
        searchCounter.textContent = '0 / 0';
        searchCounter.style.display = 'inline';
      }
    },
    { signal },
  );

  // Zoom con Ctrl/Cmd + rueda acotado exclusivamente al contenedor del visor
  root.addEventListener(
    'wheel',
    (e) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      if (e.deltaY === 0) return;
      if (Math.sign(wheelZoomDelta) !== Math.sign(e.deltaY)) wheelZoomDelta = 0;
      wheelZoomDelta += e.deltaY;
      if (Math.abs(wheelZoomDelta) < WHEEL_ZOOM_THRESHOLD) return;
      if (wheelZoomDelta < 0) engine.zoomIn();
      else engine.zoomOut();
      wheelZoomDelta = 0;
    },
    { passive: false, signal },
  );

  // Al hacer clic dentro del visor (fuera de inputs/botones), enfocar el visor para atajos locales
  root.addEventListener(
    'pointerdown',
    (e) => {
      const target = e.target as HTMLElement | null;
      if (!target || target.closest('input, button, a, textarea, select')) return;
      if (!root.contains(document.activeElement)) {
        root.focus({ preventScroll: true });
      }
    },
    { passive: true, signal },
  );

  // Atajos de teclado: en modo 'inline' solo aplican cuando el foco está dentro del visor o en pantalla completa.
  document.addEventListener(
    'keydown',
    (e) => {
      if (destroyed) return;
      const inVisor = mode === 'page' || isFullscreenActive() || root.contains(document.activeElement);
      if (!inVisor) return;

      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') {
        if (isEditableElement(e.target) && e.target !== searchInput) return;
        e.preventDefault();
        openSearch();
        return;
      }

      if (e.key === 'Escape') {
        if (isEditableElement(e.target)) return;
        if (searchOpen) {
          closeSearch();
          return;
        }
        if (pseudoFullscreen) {
          leavePseudoFullscreen(false);
          return;
        }
        options.onEscape?.();
        return;
      }

      if (isEditableElement(e.target)) return;

      if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
        e.preventDefault();
        engine.goToPage(engine.getState().currentPage - 1);
      } else if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
        e.preventDefault();
        engine.goToPage(engine.getState().currentPage + 1);
      } else if (e.key === 'Home') {
        e.preventDefault();
        engine.goToPage(1);
      } else if (e.key === 'End') {
        e.preventDefault();
        engine.goToPage(engine.getState().totalPages);
      } else if (e.key === '+' || e.key === '=') {
        e.preventDefault();
        engine.zoomIn();
      } else if (e.key === '-') {
        e.preventDefault();
        engine.zoomOut();
      }
    },
    { signal },
  );

  document.addEventListener('fullscreenchange', syncFullscreenUi, { signal });
  document.addEventListener('webkitfullscreenchange' as any, syncFullscreenUi, { signal });
  window.addEventListener(
    'popstate',
    () => {
      if (pseudoFullscreen) leavePseudoFullscreen(true);
    },
    { signal },
  );

  const loadDocument: VisorPdfHandle['loadDocument'] = async (url, loadOpts = {}) => {
    if (destroyed) return;
    const resolvedUrl = url instanceof URL ? url : new URL(url, window.location.href);
    currentFallbackUrl = options.fallbackUrl ?? resolvedUrl.toString();
    clearError();
    closeSearch();
    outlinePanel.classList.remove('open');
    outlineList.replaceChildren();
    outlineLoadedDoc = null;

    try {
      await engine.loadDocument(resolvedUrl, {
        ...loadOpts,
        onReady: (info) => {
          loadOpts.onReady?.(info);
          options.onDocumentReady?.(info);
        },
        onFirstPageRendered: (info) => {
          loadOpts.onFirstPageRendered?.(info);
          options.onFirstPageRendered?.(info);
        },
        onFatalRangeError: (err) => {
          console.error('[visor-pdf]', err);
          showError('Se interrumpió la descarga del documento. Recarga para intentarlo de nuevo.');
          options.onError?.(err, 'range');
        },
      });
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      console.error('[visor-pdf]', error);
      showError('No se pudo cargar el documento. Verifica tu conexión o ábrelo directamente.');
      options.onError?.(error, 'load');
      throw error;
    }
  };

  if (options.fileUrl) {
    void loadDocument(options.fileUrl, {
      page: options.initialPage,
      fileSizeBytes: options.fileSizeBytes,
    }).catch(() => undefined);
  } else {
    loader.style.display = 'none';
  }

  return {
    loadDocument,
    setCitas: (citas) => engine.setCitas(citas),
    goToPage: (pageNum, behavior) => engine.goToPage(pageNum, behavior),
    setTema: (tema) => {
      if (tema === 'zulu') root.dataset.tema = 'zulu';
      else delete root.dataset.tema;
    },
    showError,
    clearError,
    setLoading: (loading) => {
      loader.style.display = loading ? 'flex' : 'none';
    },
    openFullscreen,
    exitFullscreen,
    getState: () => engine.getState(),
    destroy: () => {
      if (destroyed) return;
      destroyed = true;
      if (pseudoFullscreen) leavePseudoFullscreen(false);
      abortCtrl.abort();
      engine.destroy();
      root.remove();
    },
  };
}
