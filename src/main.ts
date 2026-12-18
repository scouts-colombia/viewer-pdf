import '@scouts-colombia/visor-pdf/styles.css';
import './standalone.css';
import {
  PDFJS_VERSION,
  esOtroDocumento,
  leerMensajeCitas,
  mountVisorPdf,
  paginaValida,
  validatePdfUrl,
} from '@scouts-colombia/visor-pdf';

function leerParametros(): URLSearchParams {
  const search = new URLSearchParams(window.location.search);
  const hash = window.location.hash.length > 1 ? new URLSearchParams(window.location.hash.slice(1)) : null;
  if (!hash) return search;
  // Permite abrir con #file=... manteniendo ?file=... con prioridad si ambos existen.
  const merged = new URLSearchParams(hash);
  for (const [k, v] of search.entries()) merged.set(k, v);
  return merged;
}

const params = leerParametros();
const tema = params.get('tema') === 'zulu' ? 'zulu' : 'institucional';
if (tema === 'zulu') document.documentElement.dataset.tema = 'zulu';

const validar = (raw: string) => validatePdfUrl(raw, { allowLocalhost: import.meta.env.DEV });
const rawUrl = params.get('file') ?? '';
const pdfUrl = validar(rawUrl);
const embebido = window.parent !== window;

const ORIGEN_CITAS = /^https:\/\/([a-z0-9-]+\.)*scout\.org\.co$|^http:\/\/localhost:\d+$/;
const root = document.getElementById('visor-root')!;

let documentoActual: URL | null = null;

function resolverUrlCarga(url: URL): URL {
  return import.meta.env.DEV && url.hostname.endsWith('cdnscout.org')
    ? new URL('/cdn-proxy' + url.pathname + url.search, window.location.origin)
    : url;
}

if (!pdfUrl && !rawUrl && !embebido) {
  window.location.replace('/landing.html');
} else {
  const visor = mountVisorPdf(root, {
    assetBaseUrl: `/pdfjs/${PDFJS_VERSION}/`,
    tema,
    mode: 'page',
    showFullscreenButton: false,
    onEscape: () => {
      if (embebido) window.parent.postMessage({ tipo: 'visor:escape' }, '*');
    },
    onError: () => {
      documentoActual = null;
    },
  });

  const abrir = (url: URL, pagina: number, alAbrir?: () => void) => {
    documentoActual = url;
    void visor
      .loadDocument(resolverUrlCarga(url), {
        page: pagina,
        onReady: alAbrir,
      })
      .catch(() => {
        documentoActual = null;
      });
  };

  window.addEventListener('message', (e: MessageEvent) => {
    if (e.source !== window.parent || !ORIGEN_CITAS.test(e.origin)) return;
    const mensaje = leerMensajeCitas(e.data, validar);
    if (!mensaje) return;

    if (esOtroDocumento(mensaje, documentoActual)) {
      abrir(mensaje.file, mensaje.pagina);
      visor.setCitas(mensaje.citas);
      return;
    }
    visor.setCitas(mensaje.citas);
    if (mensaje.pagina > 0) visor.goToPage(mensaje.pagina, 'auto');
  });

  if (pdfUrl) {
    abrir(pdfUrl, paginaValida(params.get('page')), () => {
      if (embebido) window.parent.postMessage({ tipo: 'visor:listo' }, '*');
    });
  } else if (rawUrl) {
    visor.showError('URL de documento no permitida.');
  } else if (embebido) {
    visor.setLoading(false);
    window.parent.postMessage({ tipo: 'visor:listo' }, '*');
  }
}
