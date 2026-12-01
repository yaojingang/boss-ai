export interface FieldIssue {
  readonly path: string;
  readonly message: string;
}

export class ApiError extends Error {
  constructor(readonly status: number, readonly code: string, readonly details: readonly FieldIssue[] = []) {
    super(code);
  }
}

/** CSRF 令牌来自可读 Cookie（HTTPS 下为 __Host-boss_csrf），随每个修改请求放进 X-CSRF-Token。 */
function csrfToken(): string | null {
  const entry = document.cookie.split(';').map(part => part.trim()).find(part => /^(__Host-)?boss_csrf=/.test(part));
  return entry ? entry.slice(entry.indexOf('=') + 1) : null;
}

export async function api<T>(path: string, { method = 'GET', body }: { method?: string; body?: unknown } = {}): Promise<T> {
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const token = csrfToken();
  if (method !== 'GET' && token) headers['X-CSRF-Token'] = token;
  let response: Response;
  try {
    response = await fetch(path, { method, headers, credentials: 'same-origin', cache: 'no-store', ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  } catch {
    throw new ApiError(0, 'NETWORK');
  }
  if (response.status === 204) return undefined as T;
  let data: unknown = null;
  try {
    data = await response.json();
  } catch {
    // 非 JSON 响应按状态码处理
  }
  if (!response.ok) {
    const error = data as { error?: string; details?: FieldIssue[] } | null;
    throw new ApiError(response.status, error?.error ?? `HTTP_${response.status}`, Array.isArray(error?.details) ? error.details : []);
  }
  return data as T;
}
