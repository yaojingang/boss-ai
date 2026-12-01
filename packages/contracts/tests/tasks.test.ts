import { describe, expect, it } from 'vitest';
import { digestOutputSchema, efficiencyScore, gradeOf, taskEditSchema, todoSchema, totalScore, VALUE_MODEL_V1 } from '../src/tasks.js';

describe('value model', () => {
  it('uses the confirmed v1 weights', () => {
    expect(VALUE_MODEL_V1.weights).toEqual({ business: 30, completion: 25, reuse: 20, strategy: 15, efficiency: 10 });
  });

  it('grades with A ≥ 80, B 60–79, C 40–59, D < 40', () => {
    expect([gradeOf(80), gradeOf(79), gradeOf(60), gradeOf(59), gradeOf(40), gradeOf(39)]).toEqual(['A', 'B', 'B', 'C', 'C', 'D']);
  });

  it('weights the five dimensions and rounds once', () => {
    expect(totalScore({ business: 90, completion: 80, reuse: 70, strategy: 60, efficiency: 100 })).toBe(80);
    expect(totalScore({ business: 0, completion: 0, reuse: 0, strategy: 0, efficiency: 0 })).toBe(0);
  });

  it('uses the assessment version’s grade bands at every boundary', () => {
    const bands = { A: 95, B: 75, C: 50 };
    expect([95, 94, 75, 74, 50, 49].map(score => gradeOf(score, bands))).toEqual(['A', 'B', 'B', 'C', 'C', 'D']);
  });

  it('scores Token efficiency against the median cost of similar tasks', () => {
    expect(efficiencyScore(100, 200, 10)).toBe(100);
    expect(efficiencyScore(200, 200, 10)).toBe(80);
    expect(efficiencyScore(1600, 200, 10)).toBe(20);
    expect(efficiencyScore(5000, 200, 10)).toBe(20);
    expect(efficiencyScore(100, 200, 3)).toBe(60);
    expect(efficiencyScore(0, 0, 10)).toBe(60);
  });
});

describe('schemas', () => {
  const task = { index: 0, title: '后端开发方案', status: 'done', type: '产品能力', business: 70, completion: 90, reuse: 80, strategy: 85, reason: '形成开发方案' };

  it('accepts a complete model answer and rejects unknown types or out-of-range scores', () => {
    expect(digestOutputSchema.safeParse({ summary: '今天完成方案', next: ['开始 W0'], tasks: [task] }).success).toBe(true);
    expect(digestOutputSchema.safeParse({ summary: 's', next: [], tasks: [{ ...task, type: '摸鱼' }] }).success).toBe(false);
    expect(digestOutputSchema.safeParse({ summary: 's', next: [], tasks: [{ ...task, business: 101 }] }).success).toBe(false);
  });

  it('trims model text to the display limits', () => {
    const parsed = digestOutputSchema.parse({ summary: '长'.repeat(400), next: Array.from({ length: 9 }, (_, i) => `事项 ${i}`), tasks: [{ ...task, title: '题'.repeat(80), reason: '因'.repeat(200) }] });
    expect([...parsed.summary]).toHaveLength(150);
    expect(parsed.next).toHaveLength(5);
    expect([...parsed.tasks[0]!.title]).toHaveLength(30);
    expect([...parsed.tasks[0]!.reason]).toHaveLength(80);
  });

  it('limits each ToDo column to five short items', () => {
    expect(todoSchema.safeParse({ done: [{ text: '完成 W3', tag: 'boss-ai' }], doing: [], next: [] }).success).toBe(true);
    expect(todoSchema.safeParse({ done: Array.from({ length: 6 }, () => ({ text: 'x', tag: '' })), doing: [], next: [] }).success).toBe(false);
    expect(todoSchema.safeParse({ done: [{ text: '', tag: '' }], doing: [], next: [] }).success).toBe(false);
  });

  it('accepts partial task edits only', () => {
    expect(taskEditSchema.safeParse({ private: true }).success).toBe(true);
    expect(taskEditSchema.safeParse({ type: '商机', status: 'doing' }).success).toBe(true);
    expect(taskEditSchema.safeParse({}).success).toBe(false);
    expect(taskEditSchema.safeParse({ tokens: 1 }).success).toBe(false);
  });
});
