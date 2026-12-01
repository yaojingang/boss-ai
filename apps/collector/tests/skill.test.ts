import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { installCollectorSkill } from '../src/skill.js';

const homes: string[] = [];
afterEach(() => { for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true }); });

describe('bundled collector Skill', () => {
  it('installs the same product Skill for Codex and Claude Code without credentials', () => {
    const home = mkdtempSync(join(tmpdir(), 'boss-skill-')); homes.push(home);
    for (const tool of ['codex', 'claude'] as const) {
      const file = installCollectorSkill(tool, home);
      const content = readFileSync(file, 'utf8');
      expect(file).toBe(join(home, tool === 'codex' ? '.agents' : '.claude', 'skills/boss-collector/SKILL.md'));
      expect(content).toContain('name: boss-collector');
      expect(content).toContain('projects add');
      expect(content).toContain('projects clear');
      expect(content).toContain('start --every 15m');
      expect(content).not.toContain('BOSS_LLM_API_KEY');
      expect(installCollectorSkill(tool, home)).toBe(file);
      writeFileSync(file, 'user-owned skill');
      expect(() => installCollectorSkill(tool, home)).toThrow(/同名/);
      expect(readFileSync(file, 'utf8')).toBe('user-owned skill');
    }
  });
});
