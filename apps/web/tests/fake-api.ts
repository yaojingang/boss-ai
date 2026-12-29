import { vi } from 'vitest';
import type { MeView } from '../../../packages/contracts/src/members.js';

export interface Call {
  readonly method: string;
  readonly path: string;
  readonly body: unknown;
  readonly headers: Record<string, string>;
}

type Handler = (call: Call) => { status: number; body?: unknown };

/** 按“方法 路径”分派的假接口；未登记的路径返回 404，所有调用记录在 calls 中。 */
export function fakeApi(routes: Record<string, Handler>) {
  const calls: Call[] = [];
  const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input), 'http://127.0.0.1');
    const method = (init?.method ?? 'GET').toUpperCase();
    const call: Call = {
      method, path: `${url.pathname}${url.search}`,
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
      headers: Object.fromEntries(new Headers(init?.headers).entries()),
    };
    calls.push(call);
    const handler = routes[`${method} ${url.pathname}${url.search}`] ?? routes[`${method} ${url.pathname}`];
    const result = handler ? handler(call) : { status: 404, body: { error: 'NOT_FOUND' } };
    return new Response(result.body === undefined ? null : JSON.stringify(result.body), { status: result.status, headers: { 'Content-Type': 'application/json' } });
  });
  vi.stubGlobal('fetch', fetchMock);
  return { calls, fetchMock };
}

export const ADMIN_ME: MeView = {
  member: { id: 'm-admin', name: 'Acme 管理员', email: 'owner@example.com', kind: 'human' },
  department: null,
  org: { id: 'org', name: 'Acme 团队', timezone: 'Asia/Shanghai' },
  roles: ['employee', 'boss', 'system_admin'],
  permissions: ['boss.members.manage', 'boss.self.view', 'boss.team.view'],
};

export const STAFF_ME: MeView = {
  ...ADMIN_ME,
  member: { id: 'm-staff', name: '研发员工', email: 'staff@example.com', kind: 'human' },
  department: { id: 'd-rd', name: '研发部' },
  managedDepartments: [],
  roles: ['employee'],
  permissions: ['boss.self.edit_digest', 'boss.self.view'],
};

export const LEAD_ME: MeView = {
  ...ADMIN_ME,
  member: { id: 'm-lead', name: '研发负责人', email: 'lead@example.com', kind: 'human' },
  department: { id: 'd-rd', name: '研发部' },
  managedDepartments: [{ id: 'd-rd', name: '研发部' }],
  roles: ['employee', 'department_lead'],
  permissions: ['boss.assessment.review', 'boss.self.edit_digest', 'boss.self.view', 'boss.team.view', 'boss.team.view_prompts'],
};

export const SYSADMIN_ME: MeView = {
  ...ADMIN_ME,
  member: { id: 'm-sysadmin', name: '运维管理员', email: 'ops@example.com', kind: 'human' },
  department: { id: 'd-ops', name: '运维部' },
  managedDepartments: [],
  roles: ['employee', 'system_admin'],
  permissions: ['boss.members.manage', 'boss.model.manage', 'boss.push.manage', 'boss.self.edit_digest', 'boss.self.view', 'boss.skills.manage', 'boss.sources.manage'],
};

export const READY = { status: 200, body: { status: 'ready', database: 'ok', redis: 'ok', worker: 'ok' } };
