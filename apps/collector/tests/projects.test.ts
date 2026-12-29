import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  canonical, evaluateSessionFilter, matchesProjects, projectKeyOf, ProjectSettings, safeDisplayName,
} from '../src/projects.js';
import { DEFAULT_DEVICE_POLICY } from '../../../packages/contracts/src/collector.js';

let root: string;
let config: string;
let project: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'boss-projects-'));
  config = join(root, 'config');
  project = join(root, 'Work Projects', 'Acme');
  mkdirSync(project, { recursive: true });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('local project selection', () => {
  it('keeps legacy collection until the user explicitly selects directories', () => {
    const settings = new ProjectSettings(config);
    expect(settings.read()).toEqual({ mode: 'all', directories: [], configured: false });
    expect(matchesProjects([], settings.read())).toBe(true);
  });

  it('adds canonical directories once and persists with owner-only permissions', () => {
    const settings = new ProjectSettings(config);
    settings.add(project);
    settings.add(join(project, '.'));
    const selection = new ProjectSettings(config).read();
    expect(selection).toMatchObject({ mode: 'selected', configured: true });
    expect(selection.directories).toHaveLength(1);
    expect(statSync(join(config, 'projects.json')).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(join(config, 'projects.json'), 'utf8'))).toMatchObject({ mode: 'selected' });
  });

  it('does not include siblings with the same path prefix or project name', () => {
    const settings = new ProjectSettings(config);
    const child = join(project, 'src');
    const sibling = `${project}-private`;
    const sameName = join(root, 'personal', 'Acme');
    for (const path of [child, sibling, sameName]) mkdirSync(path, { recursive: true });
    settings.add(project);
    expect(matchesProjects([project, child], settings.read())).toBe(true);
    expect(matchesProjects([sibling], settings.read())).toBe(false);
    expect(matchesProjects([sameName], settings.read())).toBe(false);
    expect(matchesProjects([], settings.read())).toBe(false);
    expect(matchesProjects([project, sibling], settings.read())).toBe(false);
  });

  it('canonicalizes symlinks and refuses an escape from a selected project', () => {
    const outside = join(root, 'outside');
    const alias = join(root, 'alias');
    mkdirSync(outside);
    symlinkSync(project, alias, 'dir');
    symlinkSync(outside, join(project, 'escape'), 'dir');
    const settings = new ProjectSettings(config);
    settings.add(alias);
    settings.add(project);
    expect(settings.read().directories).toHaveLength(1);
    expect(matchesProjects([alias], settings.read())).toBe(true);
    expect(matchesProjects([join(project, 'escape')], settings.read())).toBe(false);
  });

  it('keeps an empty allowlist after removing the last project or clearing it', () => {
    const settings = new ProjectSettings(config);
    settings.add(project);
    rmSync(project, { recursive: true });
    settings.remove(project);
    expect(settings.read()).toEqual({ mode: 'selected', directories: [], configured: true });
    expect(matchesProjects([root], settings.read())).toBe(false);
    settings.all();
    expect(settings.read()).toEqual({ mode: 'all', directories: [], configured: true });
    settings.clear();
    expect(settings.read()).toEqual({ mode: 'selected', directories: [], configured: true });
  });

  it('rejects missing directories, files and corrupted configuration without widening scope', () => {
    const settings = new ProjectSettings(config);
    expect(() => settings.add('')).toThrow(/目录/);
    expect(() => settings.remove('')).toThrow(/目录/);
    expect(() => settings.add(join(root, 'missing'))).toThrow(/目录/);
    const file = join(root, 'file');
    writeFileSync(file, 'test');
    expect(() => settings.add(file)).toThrow(/目录/);
    settings.add(project);
    writeFileSync(join(config, 'projects.json'), '{broken');
    expect(() => settings.read()).toThrow(/配置/);
    writeFileSync(join(config, 'projects.json'), JSON.stringify({ mode: 'selected', directories: ['relative'] }));
    expect(() => settings.read()).toThrow(/配置/);
  });

  it('disambiguates duplicate directory names safely without exposing usernames or drive letters', () => {
    expect(safeDisplayName('/Users/dev/work/docs', false, 'dev')).toBe('docs');
    expect(safeDisplayName('/Users/dev/work/docs', true, 'dev')).toBe('work / docs');
    expect(safeDisplayName('/Users/dev/docs', true, 'dev')).toBe('docs');
    expect(safeDisplayName('C:\\Users\\dev\\clientA\\docs', true, 'dev')).toBe('clientA / docs');
    expect(projectKeyOf('/Users/dev/work/docs')).toMatch(/^[a-f0-9]{16}$/);
  });

  it('applies three-layer local filtering (directory allowlist, exclude keywords with word boundaries, mixed-directory include keywords)', () => {
    const mixed = join(root, 'mixed-zone');
    mkdirSync(mixed, { recursive: true });
    const settings = new ProjectSettings(config);
    settings.add(project);
    const keyMap = settings.rememberPaths([project, mixed]);
    const mixedKey = projectKeyOf(canonical(mixed));
    const policy = {
      ...DEFAULT_DEVICE_POLICY,
      excludeKeywords: ['个人简历', 'hr'],
      mixedProjectRules: [{ projectKey: mixedKey, includeKeywords: ['客户交付', 'BOSS'] }],
    };

    // 工作目录内正常放行；英文词边界避免 hr 误伤 three
    expect(evaluateSessionFilter({ projectPaths: [project], userText: 'fix three bugs in api' }, settings.read(), policy, keyMap)).toEqual({ allowed: true });
    // 命中排除词（英文词边界或中文）直接本机拦截
    expect(evaluateSessionFilter({ projectPaths: [project], userText: 'ask HR about leave' }, settings.read(), policy, keyMap)).toEqual({ allowed: false, reason: 'excluded_keyword' });
    expect(evaluateSessionFilter({ projectPaths: [project], userText: '帮我改下个人简历' }, settings.read(), policy, keyMap)).toEqual({ allowed: false, reason: 'excluded_keyword' });
    // 混杂目录：命中工作词放行，未命中拦截
    expect(evaluateSessionFilter({ projectPaths: [mixed], userText: '整理本周客户交付周报' }, settings.read(), policy, keyMap)).toEqual({ allowed: true });
    expect(evaluateSessionFilter({ projectPaths: [mixed], userText: '周末去哪里玩比较好' }, settings.read(), policy, keyMap)).toEqual({ allowed: false, reason: 'missing_include_keyword' });
    // 全局工作词模式
    const globalKwPolicy = { ...DEFAULT_DEVICE_POLICY, mode: 'keywords' as const, globalIncludeKeywords: ['季度复盘'] };
    expect(evaluateSessionFilter({ projectPaths: [mixed], userText: '写一下季度复盘材料' }, settings.read(), globalKwPolicy, keyMap)).toEqual({ allowed: true });
    expect(evaluateSessionFilter({ projectPaths: [project], userText: '今天中午吃什么' }, settings.read(), globalKwPolicy, keyMap)).toEqual({ allowed: false, reason: 'missing_include_keyword' });
  });
});
