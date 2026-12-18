export interface CopyPdfjsAssetsOptions {
  destBaseDir: string;
  pdfjsDir?: string;
  logger?: ((message: string) => void) | null;
}

export interface CopyPdfjsAssetsResult {
  version: string;
  targetDir: string;
  pkgDir: string;
}

export function resolvePdfjsPackageDir(pdfjsDir?: string): string;
export function copyPdfjsAssets(options: CopyPdfjsAssetsOptions): CopyPdfjsAssetsResult;
