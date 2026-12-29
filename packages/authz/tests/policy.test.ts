import { describe, expect, it } from 'vitest';
import { canSeeMember, isSuperAdmin, permissionsOf, reachFor, ROLES, VISIBILITY, type Actor } from '../src/index.js';

const DEPT = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const base = { orgId: 'org', memberId: 'me', departmentId: DEPT };
const employee: Actor = { ...base, grants: [] };
const lead: Actor = { ...base, grants: [{ role: 'department_lead', scope: { kind: 'department', departmentId: DEPT } }] };
const boss: Actor = { ...base, grants: [{ role: 'boss', scope: { kind: 'org' } }] };
const admin: Actor = { ...base, grants: [{ role: 'system_admin', scope: { kind: 'org' } }] };

describe('roles', () => {
  it('gives every member the employee permissions', () => {
    expect([...permissionsOf(employee)].sort()).toEqual(['boss.self.edit_digest', 'boss.self.view']);
  });

  it('separates team visibility from configuration', () => {
    expect(permissionsOf(boss).has('boss.team.view')).toBe(true);
    expect(permissionsOf(boss).has('boss.members.manage')).toBe(false);
    expect(permissionsOf(admin).has('boss.members.manage')).toBe(true);
    expect(permissionsOf(admin).has('boss.team.view')).toBe(false);
  });

  it('declares the four prototype roles with scopes', () => {
    expect(Object.keys(ROLES)).toEqual(['employee', 'department_lead', 'boss', 'system_admin']);
    expect(ROLES.department_lead.scope).toBe('department');
  });

  it('restricts CLI administration and web deployment strictly to org-level system_admin', () => {
    expect(isSuperAdmin(employee)).toBe(false);
    expect(isSuperAdmin(lead)).toBe(false);
    expect(isSuperAdmin(boss)).toBe(false);
    expect(isSuperAdmin({ ...base, grants: [{ role: 'system_admin', scope: { kind: 'department', departmentId: DEPT } }] })).toBe(false);
    expect(isSuperAdmin(admin)).toBe(true);
    expect(permissionsOf(admin).has('boss.cli.admin')).toBe(true);
    expect(permissionsOf(admin).has('boss.web.deploy')).toBe(true);
    expect(permissionsOf(boss).has('boss.cli.admin')).toBe(false);
    expect(permissionsOf(boss).has('boss.web.deploy')).toBe(false);
  });
});

describe('reach', () => {
  it('limits employees to themselves and denies team views', () => {
    expect(reachFor(employee, 'boss.self.view')).toEqual({ kind: 'self' });
    expect(reachFor(employee, 'boss.team.view')).toEqual({ kind: 'none' });
  });

  it('limits department leads to their departments', () => {
    expect(reachFor(lead, 'boss.team.view')).toEqual({ kind: 'departments', ids: [DEPT] });
    expect(reachFor(lead, 'boss.team.view_prompts')).toEqual({ kind: 'departments', ids: [DEPT] });
  });

  it('gives organization roles organization reach', () => {
    expect(reachFor(boss, 'boss.team.view')).toEqual({ kind: 'org' });
    expect(reachFor(admin, 'boss.members.manage')).toEqual({ kind: 'org' });
  });

  it('prefers organization reach when grants overlap', () => {
    expect(reachFor({ ...base, grants: [...lead.grants, ...boss.grants] }, 'boss.team.view')).toEqual({ kind: 'org' });
  });
});

describe('canSeeMember', () => {
  it('checks the member against the reach', () => {
    expect(canSeeMember(employee, 'boss.self.view', { id: 'me', departmentId: DEPT })).toBe(true);
    expect(canSeeMember(employee, 'boss.team.view', { id: 'other', departmentId: DEPT })).toBe(false);
    expect(canSeeMember(lead, 'boss.team.view', { id: 'other', departmentId: DEPT })).toBe(true);
    expect(canSeeMember(lead, 'boss.team.view', { id: 'other', departmentId: OTHER })).toBe(false);
    expect(canSeeMember(lead, 'boss.team.view', { id: 'other', departmentId: null })).toBe(false);
    expect(canSeeMember(boss, 'boss.team.view', { id: 'other', departmentId: OTHER })).toBe(true);
  });
});

describe('visibility table', () => {
  it('matches the confirmed visibility rules', () => {
    expect(VISIBILITY.map(row => [row.role, row.self, row.team, row.prompts, row.configure])).toEqual([
      ['employee', 'yes', 'no', 'no', 'no'],
      ['department_lead', 'yes', 'department', 'department_audited', 'no'],
      ['boss', 'yes', 'org', 'org_audited', 'no'],
      ['system_admin', 'yes', 'no', 'no', 'yes'],
    ]);
  });
});
