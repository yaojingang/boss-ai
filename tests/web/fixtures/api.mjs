export const ADMIN_ME = {
  member: { id: '3d6b460b-0000-4000-8000-000000000001', name: 'Acme 管理员', email: 'owner@example.com', kind: 'human' },
  department: null,
  org: { id: '86bdf1da-0000-4000-8000-000000000001', name: 'Acme 团队', timezone: 'Asia/Shanghai' },
  roles: ['employee', 'boss', 'system_admin'],
  permissions: ['boss.members.manage', 'boss.self.edit_digest', 'boss.self.view', 'boss.team.view'],
};

export const ROLES = [
  { role: 'employee', label: '员工', self: 'yes', team: 'no', prompts: 'no', configure: 'no' },
  { role: 'department_lead', label: '部门负责人', self: 'yes', team: 'department', prompts: 'department_audited', configure: 'no' },
  { role: 'boss', label: '老板', self: 'yes', team: 'org', prompts: 'org_audited', configure: 'no' },
  { role: 'system_admin', label: '系统管理员', self: 'yes', team: 'no', prompts: 'no', configure: 'yes' },
];

const json = (route, status, body) => route.fulfill({ status, contentType: 'application/json', body: body === undefined ? '' : JSON.stringify(body) });

/**
 * 页面主流程用的内存接口：登录、成员、部门、授权。真实接口行为由 PostgreSQL 集成测试覆盖。
 * 修改请求必须带 X-CSRF-Token，否则返回 403，与服务端一致。
 */
export async function installFakeApi(page, { signedIn = false } = {}) {
  const state = {
    signedIn,
    departments: [{ id: 'd-rd', name: '研发部', parentId: null, memberCount: 0 }],
    members: [{ id: ADMIN_ME.member.id, kind: 'human', name: 'Acme 管理员', email: 'owner@example.com', status: 'active', department: null, owner: null, roles: ['boss', 'system_admin'], account: { status: 'active' } }],
    grants: {},
  };
  const csrfOk = request => request.headers()['x-csrf-token'] === 'csrf-test-token';

  await page.route('**/readyz', route => json(route, 200, { status: 'ready', database: 'ok', redis: 'ok', worker: 'ok' }));
  await page.route('**/api/**', async route => {
    const request = route.request();
    const url = new URL(request.url());
    const method = request.method();
    const path = url.pathname;
    const body = request.postData() ? JSON.parse(request.postData()) : undefined;

    if (path === '/api/auth/login' && method === 'POST') {
      if (body.email !== 'owner@example.com' || body.password !== 'admin password 1') return json(route, 401, { error: 'INVALID_CREDENTIALS' });
      state.signedIn = true;
      return route.fulfill({
        status: 200, contentType: 'application/json', body: JSON.stringify(ADMIN_ME),
        headers: { 'Set-Cookie': 'boss_csrf=csrf-test-token; Path=/; SameSite=Strict' },
      });
    }
    if (!state.signedIn) return json(route, 401, { error: 'UNAUTHENTICATED' });
    if (method !== 'GET' && !csrfOk(request)) return json(route, 403, { error: 'CSRF_INVALID' });

    if (path === '/api/me') return json(route, 200, ADMIN_ME);
    if (path === '/api/auth/logout') {
      state.signedIn = false;
      return json(route, 204);
    }
    if (path === '/api/roles') return json(route, 200, ROLES);
    if (path === '/api/departments' && method === 'GET') return json(route, 200, state.departments);
    if (path === '/api/departments' && method === 'POST') {
      const department = { id: `d-${state.departments.length + 1}`, name: body.name, parentId: null, memberCount: 0 };
      state.departments.push(department);
      return json(route, 201, department);
    }
    if (path === '/api/members' && method === 'GET') return json(route, 200, { items: state.members, nextCursor: null });
    if (path === '/api/members' && method === 'POST') {
      if (body.kind === 'agent' && !body.ownerMemberId) return json(route, 422, { error: 'VALIDATION', details: [{ path: 'ownerMemberId', message: 'AGENT_OWNER_REQUIRED' }] });
      const department = state.departments.find(item => item.id === body.departmentId) ?? null;
      const member = {
        id: `m-${state.members.length + 1}`, kind: body.kind, name: body.name, email: body.email ?? null, status: 'active',
        department: department && { id: department.id, name: department.name }, owner: null, roles: [],
        account: body.password ? { status: 'active' } : 'none',
      };
      if (department) department.memberCount += 1;
      state.members.push(member);
      return json(route, 201, member);
    }
    const grantsMatch = path.match(/^\/api\/members\/([^/]+)\/grants$/);
    if (grantsMatch && method === 'GET') return json(route, 200, state.grants[grantsMatch[1]] ?? []);
    if (grantsMatch && method === 'POST') {
      const department = state.departments.find(item => item.id === body.departmentId) ?? null;
      const grant = { id: `g-${Date.now()}`, role: body.role, department: department && { id: department.id, name: department.name }, validUntil: null, createdAt: new Date().toISOString() };
      state.grants[grantsMatch[1]] = [...(state.grants[grantsMatch[1]] ?? []), grant];
      const member = state.members.find(item => item.id === grantsMatch[1]);
      member.roles = [...new Set([...member.roles, body.role])];
      return json(route, 201, grant);
    }
    const memberMatch = path.match(/^\/api\/members\/([^/]+)$/);
    if (memberMatch && method === 'PATCH') {
      const member = state.members.find(item => item.id === memberMatch[1]);
      Object.assign(member, { name: body.name, status: body.status });
      return json(route, 200, member);
    }
    return json(route, 404, { error: 'NOT_FOUND' });
  });
  return state;
}
