/** 测试用的极简浏览器：保存会话与 CSRF Cookie，修改请求带上 CSRF 头；也可用设备令牌直接调用 /v1。 */
export class Browser {
  cookies = new Map<string, string>();

  constructor(private readonly base: () => string) {}

  async request(method: string, path: string, body?: unknown, { csrf = true, bearer }: { csrf?: boolean; bearer?: string } = {}) {
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (this.cookies.size) headers.Cookie = [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ');
    const csrfToken = [...this.cookies].find(([k]) => k.endsWith('boss_csrf'))?.[1];
    if (csrf && csrfToken) headers['X-CSRF-Token'] = csrfToken;
    if (bearer) headers.Authorization = `Bearer ${bearer}`;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const response = await fetch(`${this.base()}${path}`, { method, headers, body: body === undefined ? null : JSON.stringify(body) });
    for (const line of response.headers.getSetCookie()) {
      const [pair] = line.split(';');
      const [name, value] = pair!.split('=');
      if (/Max-Age=0/i.test(line)) this.cookies.delete(name!);
      else this.cookies.set(name!, value!);
    }
    const text = await response.text();
    return { status: response.status, headers: response.headers, body: text ? JSON.parse(text) : null };
  }

  login(email: string, password: string) {
    return this.request('POST', '/api/auth/login', { email, password });
  }
}
