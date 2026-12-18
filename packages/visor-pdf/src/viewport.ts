export function isPageInViewport({ top, bottom }: { top: number; bottom: number }, height: number): boolean {
  return bottom > 0 && top < height;
}

/**
 * Calcula las dimensiones reales del backing store del canvas acotando DPR y área
 * total de píxeles para evitar cierres por memoria en iOS Safari con zoom o DPR alto.
 */
export function computeCanvasBackingSize(
  viewportWidth: number,
  viewportHeight: number,
  devicePixelRatio: number,
  maxCanvasPixels: number,
): { width: number; height: number; cssWidth: number; cssHeight: number; effectiveDpr: number } {
  const cssWidth = Math.max(1, Math.floor(viewportWidth));
  const cssHeight = Math.max(1, Math.floor(viewportHeight));
  const rawDpr = Number.isFinite(devicePixelRatio) && devicePixelRatio > 0 ? devicePixelRatio : 1;
  const maxPixels = Math.max(1, maxCanvasPixels);
  const cssArea = cssWidth * cssHeight;

  let effectiveDpr = rawDpr;
  if (cssArea * effectiveDpr * effectiveDpr > maxPixels) {
    effectiveDpr = Math.sqrt(maxPixels / cssArea);
  }
  effectiveDpr = Math.max(0.5, effectiveDpr);

  return {
    width: Math.max(1, Math.floor(viewportWidth * effectiveDpr)),
    height: Math.max(1, Math.floor(viewportHeight * effectiveDpr)),
    cssWidth,
    cssHeight,
    effectiveDpr,
  };
}
