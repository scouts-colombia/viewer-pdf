const BLOCKED_PROTOCOLS = ['javascript:', 'data:', 'file:', 'blob:', 'vbscript:'];
const DEFAULT_ALLOWED_HOSTS = ['cdnscout.org'];
const DEV_ALLOWED_HOSTS = ['localhost', '127.0.0.1'];

export interface ValidatePdfUrlOptions {
  allowLocalhost?: boolean;
  allowedHosts?: readonly string[];
}

export function validatePdfUrl(raw: string, options: ValidatePdfUrlOptions = {}): URL | null {
  if (!raw) return null;
  try {
    const u = new URL(raw);
    if (BLOCKED_PROTOCOLS.includes(u.protocol)) return null;

    const allowedHosts = options.allowedHosts ?? DEFAULT_ALLOWED_HOSTS;
    const host = u.hostname.toLowerCase();
    const prodOk =
      u.protocol === 'https:' &&
      allowedHosts.some(h => host === h || host.endsWith('.' + h));
    const devOk =
      Boolean(options.allowLocalhost) &&
      (u.protocol === 'http:' || u.protocol === 'https:') &&
      DEV_ALLOWED_HOSTS.includes(host);

    return prodOk || devOk ? u : null;
  } catch {
    return null;
  }
}
