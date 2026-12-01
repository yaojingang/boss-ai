import type { PoolClient } from 'pg';
import type { OkrDepartment, OkrMember } from '../../contracts/src/okr.js';
/** 供目标领域在组织事务内校验分工；最终候选名单由目标领域按当前角色和参与范围过滤。 */
export async function readOkrDirectory(client: PoolClient): Promise<{
    members: OkrMember[];
    departments: OkrDepartment[];
}> {
    const members = (await client.query<OkrMember>(`SELECT id,name,kind,department_id AS "departmentId",owner_member_id AS "ownerMemberId",status FROM boss.members ORDER BY created_at,id`)).rows;
    const departments = (await client.query<OkrDepartment>('SELECT id,name FROM boss.departments ORDER BY name,id')).rows;
    return { members, departments };
}
