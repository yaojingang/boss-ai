import { readFileSync } from 'node:fs';
import { expect,it } from 'vitest';
import { skillManifestSchema,taskReportSchema } from '../src/skills.js';
import { gatewayPageSchema,outputSchema } from '../../integrations/src/liekan/protocol.js';
import { systemUsageBatchSchema,systemUsageItemSchema } from '../src/system-usage.js';
const jsonExamples=(file:string)=>[...readFileSync(new URL(file,import.meta.url),'utf8').matchAll(/```json\n([\s\S]*?)\n```/g)].map(match=>JSON.parse(match[1]!));
it('keeps public integration examples valid against the implemented contracts',()=>{
  const [skill,report,usage]=jsonExamples('../../../guide/integrations.md');expect(skillManifestSchema.safeParse(skill).success).toBe(true);
  expect(systemUsageBatchSchema.safeParse(usage).success).toBe(true);expect(systemUsageItemSchema.safeParse(usage.usage[0]).success).toBe(true);
  const {idempotency_key,...body}=report;expect(idempotency_key).toBeTruthy();expect(taskReportSchema.safeParse(body).success).toBe(true);
  const [calls,output]=jsonExamples('../../../guide/liekan.md');expect(gatewayPageSchema.safeParse(calls).success).toBe(true);expect(outputSchema.safeParse(output).success).toBe(true);
});
