import { reachFor, type Actor } from '../../authz/src/index.js';
import type { OkrMember } from '../../contracts/src/okr.js';
import type { Graph, ObjectiveRow, KrRow, ProjectRow, TaskRow } from './model.js';
export const organizationManager = (actor: Actor): boolean => reachFor(actor, 'boss.team.view').kind === 'org';
export function departmentManager(actor: Actor, department: string | null): boolean {
    const reach = reachFor(actor, 'boss.team.view');
    return reach.kind === 'org' || (reach.kind === 'departments' && department !== null && reach.ids.includes(department));
}
export const activeMember = (g: Graph, id: string): OkrMember | undefined => g.members.find(m => m.id === id && m.status === 'active');
export function responsible(actor: Actor, g: Graph, id: string): boolean {
    const member = activeMember(g, id);
    return Boolean(member && (member.id === actor.memberId || (member.kind === 'agent' && member.ownerMemberId === actor.memberId && activeMember(g, actor.memberId)?.kind === 'human')));
}
export function managesObjective(actor: Actor, o: ObjectiveRow): boolean {
    return organizationManager(actor) || (o.level === 'team' && departmentManager(actor, o.departmentId)) || (o.level === 'personal' && o.ownerId === actor.memberId);
}
export function seesObjective(actor: Actor, o: ObjectiveRow): boolean {
    return managesObjective(actor, o) || o.ownerId === actor.memberId;
}
export const openObjective = (o: ObjectiveRow): boolean => o.status === 'draft' || o.status === 'active';
export function managesKr(actor: Actor, g: Graph, k: KrRow): boolean {
    const o = g.objectives.find(row => row.id === k.objectiveId)!;
    return managesObjective(actor, o) && openObjective(o);
}
export function seesProject(actor: Actor, g: Graph, p: ProjectRow): boolean {
    return departmentManager(actor, p.departmentId) || p.ownerId === actor.memberId || p.memberIds.some(id => responsible(actor, g, id));
}
export function managesProject(actor: Actor, p: ProjectRow): boolean {
    return departmentManager(actor, p.departmentId) || p.ownerId === actor.memberId;
}
export function editsProject(actor: Actor, g: Graph, p: ProjectRow): boolean {
    const o = g.objectives.find(row => row.id === g.keyResults.find(k => k.id === p.krId)!.objectiveId)!;
    return managesProject(actor, p) && openObjective(o) && p.status !== 'cancelled';
}
export function updatesTask(actor: Actor, g: Graph, t: TaskRow): boolean {
    const p = g.projects.find(row => row.id === t.projectId)!;
    return !['cancelled', 'completed'].includes(p.status) && (managesProject(actor, p) || responsible(actor, g, t.assigneeId));
}
export function assignable(actor: Actor, g: Graph, id: string): boolean {
    const m = activeMember(g, id);
    return Boolean(m && (responsible(actor, g, id) || departmentManager(actor, m.departmentId)));
}
