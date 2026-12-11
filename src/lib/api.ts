const rawApiBase = (import.meta.env.VITE_API_BASE_URL as string | undefined)
  ?.trim()
  .replace(/^['"]|['"]$/g, '')
  .trim() ?? '';

export const API_BASE_URL = rawApiBase.replace(/\/+$/, '').replace(/\/api$/i, '');

export function apiUrl(path: string): string {
  if (/^https?:\/\//i.test(path)) {
    return path;
  }
  const normalized = path.startsWith('/') ? path : `/${path}`;
  return API_BASE_URL ? `${API_BASE_URL}${normalized}` : normalized;
}
