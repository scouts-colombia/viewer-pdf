export {
  PDFJS_VERSION,
  PdfVisorEngine,
  SimpleEventBus,
  type EngineOptions,
  type LoadDocumentOptions,
  type ViewerState,
} from './engine.ts';
export {
  mountVisorPdf,
  type MountVisorPdfOptions,
  type VisorMode,
  type VisorPdfHandle,
  type VisorTema,
} from './mount.ts';
export {
  DEFAULT_RANGE_CHUNK_SIZE,
  DIRECT_FETCH_MAX_BYTES,
  MAX_FULL_FALLBACK_BYTES,
  TARGETED_RANGE_CHUNK_SIZE,
  parseContentRange,
  prepararCargaPdf,
  shouldUseDirectFetch,
  type CargaPdf,
  type ParsedContentRange,
  type PrepararCargaOpciones,
} from './range-transport.ts';
export {
  palabrasDePagina,
  palabrasDeTexto,
  ubicarFragmento,
  type ItemTexto,
  type Posicion,
  type Tramo,
} from './citas.ts';
export {
  esOtroDocumento,
  leerMensajeCitas,
  paginaValida,
  type Cita,
  type MensajeCitas,
} from './mensajes.ts';
export { validatePdfUrl, type ValidatePdfUrlOptions } from './security.ts';
export { computeCanvasBackingSize, isPageInViewport } from './viewport.ts';
