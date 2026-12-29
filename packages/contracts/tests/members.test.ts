import { describe, expect, it } from 'vitest';
import { createGrantSchema, createMemberSchema, listMembersQuerySchema, loginSchema, updateMemberSchema } from '../src/members.js';

const issues = (result: { success: boolean; error?: { issues: { path: PropertyKey[]; message: string }[] } }) =>
  result.success ? [] : result.error!.issues.map(issue => `${issue.path.join('.')}:${issue.message}`);

const OWNER = '11111111-1111-4111-8111-111111111111';

describe('createMemberSchema', () => {
  it('accepts a human with an email or plain username login and an agent with an owner', () => {
    expect(createMemberSchema.safeParse({ kind: 'human', name: ' 新同事 ', email: 'new@example.com', password: 'first password' }).data?.name).toBe('新同事');
    expect(createMemberSchema.safeParse({ kind: 'human', name: '系统管理员', email: 'admin', password: 'first password' }).data?.email).toBe('admin');
    expect(createMemberSchema.safeParse({ kind: 'human', name: '非法账号', email: 'bad user!' }).success).toBe(false);
    expect(createMemberSchema.safeParse({ kind: 'agent', name: '巡检', ownerMemberId: OWNER }).success).toBe(true);
  });

  it('requires an owner for agents and forbids agent logins', () => {
    expect(issues(createMemberSchema.safeParse({ kind: 'agent', name: '巡检' }))).toEqual(['ownerMemberId:AGENT_OWNER_REQUIRED']);
    expect(issues(createMemberSchema.safeParse({ kind: 'agent', name: '巡检', ownerMemberId: OWNER, email: 'a@example.com', password: 'agent password' })))
      .toEqual(['password:AGENT_CANNOT_LOGIN']);
  });

  it('requires an email to open a login and rejects unknown fields', () => {
    expect(issues(createMemberSchema.safeParse({ kind: 'human', name: '无邮箱', password: 'first password' }))).toEqual(['email:EMAIL_REQUIRED_FOR_LOGIN']);
    expect(createMemberSchema.safeParse({ kind: 'human', name: 'x', role: 'boss' }).success).toBe(false);
    expect(createMemberSchema.safeParse({ kind: 'human', name: 'x', password: 'short', email: 'a@example.com' }).success).toBe(false);
  });
});

describe('createGrantSchema', () => {
  it('requires a department only for department leads', () => {
    expect(createGrantSchema.safeParse({ role: 'department_lead', departmentId: OWNER }).success).toBe(true);
    expect(issues(createGrantSchema.safeParse({ role: 'department_lead' }))).toEqual(['departmentId:DEPARTMENT_REQUIRED']);
    expect(issues(createGrantSchema.safeParse({ role: 'boss', departmentId: OWNER }))).toEqual(['departmentId:DEPARTMENT_NOT_ALLOWED']);
    expect(createGrantSchema.safeParse({ role: 'system_admin', validUntil: '2026-12-31T00:00:00+08:00' }).success).toBe(true);
    expect(createGrantSchema.safeParse({ role: 'owner' }).success).toBe(false);
  });
});

describe('other schemas', () => {
  it('rejects empty updates', () => {
    expect(updateMemberSchema.safeParse({}).success).toBe(false);
    expect(updateMemberSchema.safeParse({ departmentId: null }).success).toBe(true);
  });

  it('bounds list queries and login input', () => {
    expect(listMembersQuerySchema.parse({})).toEqual({ limit: 50 });
    expect(listMembersQuerySchema.safeParse({ limit: '201' }).success).toBe(false);
    expect(loginSchema.safeParse({ email: 'a@example.com', password: '' }).success).toBe(false);
  });
});
