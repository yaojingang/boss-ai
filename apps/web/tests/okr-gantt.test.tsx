import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it } from 'vitest';
import { OkrGantt, ganttWindow } from '../src/okr-gantt.js';
import { okrFixture } from './okr-fixture.js';
describe('bounded Gantt renderer',()=>{
  it('bounds a valid year0001–9999 span to366days, clips coordinates and navigates windows',async()=>{
    const b=okrFixture(),s={...b,projects:[{...b.projects[0]!,startDate:'0001-01-01',endDate:'9999-12-31'}],tasks:[{...b.tasks[0]!,startDate:'0001-01-01',endDate:'0001-01-10'},{...b.tasks[1]!,startDate:'9999-12-31',endDate:'9999-12-31'}]};
    const window=ganttWindow(s.projects,s.context.selectedPeriod);expect(window.count).toBeLessThanOrEqual(366);expect(window.start).toBe('2026-10-01');
    render(<MemoryRouter><OkrGantt s={s} projects={s.projects}/></MemoryRouter>);await userEvent.click(screen.getByRole('button',{name:'日'}));expect(document.querySelectorAll('.gt-ticks span').length).toBeLessThanOrEqual(366);expect(screen.getAllByText('当前时段外')).toHaveLength(2);
    const width=Number((document.querySelector('.gt-dependencies') as SVGElement).getAttribute('width'));for(const bar of document.querySelectorAll<HTMLElement>('.gt-bar,.gt-milestone')){expect(parseFloat(bar.style.left)).toBeGreaterThanOrEqual(0);expect(parseFloat(bar.style.left)+(parseFloat(bar.style.width)||0)).toBeLessThanOrEqual(width);}for(const path of document.querySelectorAll('.gt-dependencies path'))for(const n of path.getAttribute('d')!.match(/-?\d+(?:\.\d+)?/g)!.map(Number)){expect(n).toBeGreaterThanOrEqual(0);expect(n).toBeLessThanOrEqual(width);}
    const initial=screen.getByLabelText('当前排期时段').textContent;await userEvent.click(screen.getByRole('button',{name:'下一时段'}));expect(screen.getByLabelText('当前排期时段').textContent).not.toBe(initial);await userEvent.click(screen.getByRole('button',{name:'上一时段'}));expect(screen.getByLabelText('当前排期时段').textContent).toBe(initial);
  });
  it('retains the original padded date range for an ordinary schedule',()=>{const s=okrFixture();const window=ganttWindow(s.projects,s.context.selectedPeriod);expect(window).toMatchObject({start:'2026-10-26',end:'2026-12-20',count:56,wide:false});render(<MemoryRouter><OkrGantt s={s} projects={s.projects}/></MemoryRouter>);expect(screen.queryByRole('button',{name:'下一时段'})).not.toBeInTheDocument();});
});
