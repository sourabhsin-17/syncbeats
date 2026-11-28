const rawApiBase = String(import.meta.env.VITE_API_BASE_URL || '').trim().replace(/\/+$/, '');
const rawWsBase = String(import.meta.env.VITE_WS_BASE_URL || '').trim().replace(/\/+$/, '');

export const API_BASE_URL = rawApiBase;

export function apiUrl(path: string): string {
  const normalized = path.startsWith('/') ? path : `/${path}`;
  return API_BASE_URL ? `${API_BASE_URL}${normalized}` : normalized;
}

export function wsUrl(): string {
  if (rawWsBase) {
    return rawWsBase.endsWith('/ws') ? rawWsBase : `${rawWsBase}/ws`;
  }
  if (API_BASE_URL) {
    const derived = API_BASE_URL.replace(/^http:/i, 'ws:').replace(/^https:/i, 'wss:');
    return `${derived}/ws`;
  }
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${protocol}//${window.location.host}/ws`;
}

export function resolveMediaUrl(url: string | undefined): string {
  if (!url) return '';
  if (url.startsWith('/api/')) {
    return apiUrl(url);
  }
  return url;
}

export async function fetchApi(path: string, init?: RequestInit): Promise<Response> {
  return fetch(apiUrl(path), {
    ...init,
    credentials: 'include',
  });
}

export async function readApiError(
  resp: Response,
  fallback: string,
): Promise<{ message: string; code?: string; requestId?: string }> {
  const contentType = (resp.headers.get('content-type') || '').toLowerCase();
  if (contentType.includes('application/json')) {
    const body = (await resp.json().catch(() => ({}))) as {
      error?: string;
      code?: string;
      requestId?: string;
    };
    if (body.error) {
      return {
        message: body.error,
        code: body.code,
        requestId: body.requestId,
      };
    }
  }
  if (resp.status === 404) {
    return {
      message:
        'Backend API endpoint not found (404). Verify VITE_API_BASE_URL points to your running SyncBeats Node server.',
    };
  }
  if (resp.status >= 500) {
    return {
      message: `${fallback} (HTTP ${resp.status} server error — check backend deployment logs or VITE_API_BASE_URL).`,
    };
  }
  return { message: fallback };
}
