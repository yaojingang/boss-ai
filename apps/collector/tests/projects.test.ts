import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ProjectSettings, matchesProjects } from '../src/projects.js';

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
});
