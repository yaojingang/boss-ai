import { boolean, pgSchema, timestamp, uuid, varchar } from 'drizzle-orm/pg-core';

export const boss = pgSchema('boss');

export const orgs = boss.table('orgs', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: varchar('name', { length: 200 }).notNull(),
  timezone: varchar('timezone', { length: 64 }).notNull(),
  uploadPromptSummaries: boolean('upload_prompt_summaries').notNull().default(true),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const departments = boss.table('departments', {
  id: uuid('id').primaryKey().defaultRandom(),
  orgId: uuid('org_id').notNull(),
  name: varchar('name', { length: 120 }).notNull(),
  parentId: uuid('parent_id'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const members = boss.table('members', {
  id: uuid('id').primaryKey().defaultRandom(),
  orgId: uuid('org_id').notNull(),
  kind: varchar('kind', { length: 16 }).$type<'human' | 'agent'>().notNull(),
  name: varchar('name', { length: 120 }).notNull(),
  email: varchar('email', { length: 320 }),
  departmentId: uuid('department_id'),
  ownerMemberId: uuid('owner_member_id'),
  status: varchar('status', { length: 16 }).$type<'active' | 'disabled'>().notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});
