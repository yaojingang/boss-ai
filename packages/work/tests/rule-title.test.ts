import { describe, expect, it } from 'vitest';
import { ruleTitle } from '../src/pipeline.js';

describe('ruleTitle', () => {
  it('drops pasted links and keeps the request', () => {
    expect(ruleTitle('[https://localhost:18443/data/tasks](https://localhost:18443/data/tasks) 我觉得在任务中心加自动核查', 'geo')).toBe('我觉得在任务中心加自动核查');
    expect(ruleTitle('[数据看板](https://example.com/x) 改成整行布局', 'boss-ai')).toBe('数据看板 改成整行布局');
    expect(ruleTitle('看一下 https://www.geohui.com/p/1000 的加载闪跳', 'geo')).toBe('看一下 的加载闪跳');
  });

  it('cleans links cut off by the 90-character summary and leading symbols', () => {
    expect(ruleTitle('[https://localhost:18443/data/tasks/f459e3e9-48b3-49b2-b6c4-ea30807ce830](https://localhos', 'geo')).toBe('geo 会话');
    expect(ruleTitle('| Acme后台再提交一个品牌词的监控任务', 'geo')).toBe('Acme后台再提交一个品牌词的监控任务');
    expect(ruleTitle('**ACME** 把采集到的数据', 'geo')).toBe('ACME 把采集到的数据');
    expect(ruleTitle('# 背景 先梳理需求', 'geo')).toBe('背景 先梳理需求');
  });

  it('falls back to the project when nothing is left and trims to 30 characters', () => {
    expect(ruleTitle('[https://localhost:18443/data/](https://localhost:18443/data/)', 'explore-the-geo-system')).toBe('explore-the-geo-system 会话');
    expect(ruleTitle(null, 'boss-ai')).toBe('boss-ai 会话');
    expect([...ruleTitle('长'.repeat(50), 'p')]).toHaveLength(30);
  });
});
