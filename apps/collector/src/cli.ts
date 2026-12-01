#!/usr/bin/env node
import { homedir, hostname } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { AutomationState, parseInterval, runAutomaticSync } from './automation.js';
import { Collector } from './collector.js';
import { installCollectorSkill } from './skill.js';
import { defaultTokenStore } from './token-store.js';
import { NativeScheduler } from './scheduler.js';

const HELP = `boss-collector：汇总本机 Claude Code、Codex 用量并上传到 BOSS AI

  pair <配对码> --server <地址> [--name <设备名>]   绑定设备（配对码在网页“AI 工作台采集”生成）
  scan [--since YYYY-MM-DD]                         本地预览将要上传的内容，不发送
  sync [--since YYYY-MM-DD] [--full]                增量上传；--full 忽略本地记录全部重传
  status                                            查看配对与最近同步
  prompts on|off                                    开启或关闭首条指令摘要上传
  projects list                                     查看本机采集目录
  projects add|remove <目录>                         添加或移除项目（含子目录）
  projects clear                                    清空清单，暂停所有项目采集
  projects all                                      明确允许所有项目
  skill install codex|claude                         安装配套 Skill
  start [--every 15m] [--session]                    自动同步；macOS/Windows 默认登录后自启，--session 仅本次
  stop                                              请求停止后台同步
  logs                                              查看最近 50 行自动同步日志

只上传 Token 统计、项目目录名和脱敏截断的首条指令摘要；对话原文与文件内容不离开本机。`;

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: { server: { type: 'string' }, name: { type: 'string' }, since: { type: 'string' }, full: { type: 'boolean' }, help: { type: 'boolean', short: 'h' }, every: { type: 'string' }, instance: { type: 'string' }, registration: { type: 'string' }, session: { type: 'boolean' }, directory: { type: 'string' }, 'source-home': { type: 'string' }, 'token-store': { type: 'string' } },
});

const managed = positionals[0] === '_managed';
const configDir = managed && values.directory ? values.directory : process.env.BOSS_COLLECTOR_HOME ?? join(homedir(), '.boss-collector');
if (managed && values['token-store']) process.env.BOSS_COLLECTOR_TOKEN_STORE = values['token-store'];
const collector = new Collector({ configDir, sourceHome: managed && values['source-home'] ? values['source-home'] : process.env.BOSS_COLLECTOR_SOURCE_HOME ?? homedir(), tokens: defaultTokenStore(configDir) });
const automation = new AutomationState(configDir);
const scheduler = new NativeScheduler({ platform: process.platform, home: homedir(), directory: configDir, node: process.execPath, cli: process.argv[1]!, execArgs: process.execArgv, environment: process.env });
const since = values.since ? new Date(`${values.since}T00:00:00+08:00`) : undefined;
const tokens = (value: number) => (value >= 1e8 ? `${(value / 1e8).toFixed(2)} 亿` : value >= 1e4 ? `${(value / 1e4).toFixed(1)} 万` : String(value));
function showProjects() {
  const selection = collector.projects();
  process.stdout.write(selection.mode === 'all' ? `采集范围：全部项目${selection.configured ? '' : '（原有默认，请显式设置后启动自动同步）'}\n`
    : selection.directories.length ? `采集范围：指定项目（含子目录）\n${selection.directories.map(path => `  ${path}`).join('\n')}\n` : '采集范围：空清单，不采集任何项目\n');
}

try {
  const [command, argument, detail] = values.help ? [] : positionals;
  const counts: Readonly<Record<string, number>> = { pair: 2, scan: 1, sync: 1, status: 1, prompts: 2, projects: argument === 'add' || argument === 'remove' ? 3 : 2, skill: 3, start: 1, _run: 1, _managed: 1, stop: 1, logs: 1 };
  if (command && !(command in counts)) throw new Error('未知命令，请运行 --help 查看可用命令');
  if (command && positionals.length !== counts[command]) throw new Error('参数数量不正确，请运行 --help 查看命令用法');
  const allowed: Readonly<Record<string, readonly string[]>> = { pair: ['server', 'name'], scan: ['since'], sync: ['since', 'full'], start: ['every', 'session'], _run: ['instance'], _managed: ['registration', 'directory', 'source-home', 'token-store'] };
  if (!values.help) for (const key of Object.keys(values)) {
    if (key !== 'help' && !allowed[command ?? '']?.includes(key)) throw new Error(`当前命令不支持 --${key}`);
  }
  if (!values.help && values.since && (!/^\d{4}-\d{2}-\d{2}$/.test(values.since)
    || !Number.isFinite(Date.parse(`${values.since}T00:00:00Z`))
    || new Date(`${values.since}T00:00:00Z`).toISOString().slice(0, 10) !== values.since)) throw new Error('日期应为有效的 YYYY-MM-DD');
  switch (command) {
    case 'pair': {
      if (!argument || !values.server) throw new Error('用法：boss-collector pair <配对码> --server <地址>');
      const result = await collector.pair({ code: argument, server: values.server, name: values.name ?? hostname() });
      process.stdout.write(`已绑定：${result.org} · ${result.member}\n`);
      break;
    }
    case 'scan': {
      const preview = await collector.scan(since ? { since } : {});
      process.stdout.write(`会话 ${preview.summary.sessions} 个，用量 ${preview.summary.usageRows} 行；Codex ${tokens(preview.summary.tokens.codex)}，Claude Code ${tokens(preview.summary.tokens.claude_code)}\n`);
      for (const sample of preview.samples) process.stdout.write(`  ${sample.tool}  ${sample.project}  ${sample.promptSummary ?? '（无上传摘要）'}\n`);
      if (preview.parseErrors) process.stdout.write(`日志解析异常 ${preview.parseErrors} 个，会在下次扫描重试。\n`);
      break;
    }
    case 'sync': {
      const result = await collector.sync({ ...(since ? { since } : {}), full: Boolean(values.full) });
      process.stdout.write(`已上传会话 ${result.sessions} 个、用量 ${result.usageRows} 行${result.rejected ? `；被拒 ${result.rejected} 条：${result.reasons.join('、')}` : ''}\n`);
      if (result.rejected) process.exitCode = 2;
      if (result.parseErrors) { process.stdout.write(`日志解析异常 ${result.parseErrors} 个，请检查工作台日志格式；下次同步会重试。\n`); process.exitCode = 2; }
      break;
    }
    case 'status': {
      const status = collector.status();
      process.stdout.write(status.paired
        ? `已绑定 ${status.org} · ${status.member}（${status.device}）\n服务器 ${status.server}\n最近同步 ${status.lastSyncAt ?? '尚未同步'}，跟踪会话 ${status.trackedSessions} 个\n指令摘要上传：${status.uploadPrompts ? '开启' : '关闭'}\n`
        : '尚未配对\n');
      showProjects();
      if (status.paired) process.stdout.write(`待上传 ${status.pendingSessions} 个会话、${status.pendingUsageRows} 行用量；日志解析异常 ${status.parseErrors} 个\n最近错误：${status.lastError ?? '无'}\n`);
      const running = automation.status();
      const native = scheduler.status();
      process.stdout.write(running ? `自动采集：${running.stopRequested ? '停止中' : '运行中'}，间隔 ${running.intervalMs / 60_000} 分钟\n` : native?.enabled ? '自动采集：已启用，等待任务启动\n' : '自动采集：未运行\n');
      if (native) process.stdout.write(`登录后自启：${native.enabled ? '已启用' : '任务未加载'}\n`);
      break;
    }
    case 'prompts': {
      if (argument !== 'on' && argument !== 'off') throw new Error('用法：boss-collector prompts on|off');
      collector.setUploadPrompts(argument === 'on');
      process.stdout.write(`指令摘要上传已${argument === 'on' ? '开启' : '关闭'}，下次同步生效\n`);
      break;
    }
    case 'projects': {
      switch (argument) {
        case 'add':
        case 'remove':
          if (!detail || positionals.length !== 3) throw new Error('用法：projects add|remove <目录>，含空格的路径请加引号');
          if (argument === 'add') collector.addProject(detail); else collector.removeProject(detail);
          break;
        case 'clear': collector.clearProjects(); break;
        case 'all': collector.allowAllProjects(); break;
        case 'list': break;
        default: throw new Error('用法：projects list|add|remove|clear|all');
      }
      showProjects();
      break;
    }
    case 'skill': {
      if (argument !== 'install' || (detail !== 'codex' && detail !== 'claude')) throw new Error('用法：skill install codex|claude');
      process.stdout.write(`已安装 BOSS AI 采集 Skill：${installCollectorSkill(detail)}\n`);
      break;
    }
    case 'start': {
      if (!collector.config() || !defaultTokenStore(configDir).load()) throw new Error('请先配对设备后启动自动同步');
      if (!collector.projects().configured) throw new Error('请先用 projects add 选择项目，或用 projects all 明确允许所有项目');
      const interval = parseInterval(values.every ?? '15m');
      if (automation.status()) throw new Error('自动采集已在运行，请先运行 stop');
      if (!values.session && scheduler.supported) {
        scheduler.install(interval);
        process.stdout.write(`已启动自动采集，间隔 ${interval / 60_000} 分钟，登录后自启已启用。用 stop 停止并移除自启。\n`);
        break;
      }
      const instance = automation.reserve(interval);
      try {
        const child = spawn(process.execPath, [...process.execArgv, process.argv[1]!, '_run', '--instance', instance], {
          detached: true, stdio: 'ignore', windowsHide: true, env: process.env,
        });
        await once(child, 'spawn');
        automation.attach(instance, child.pid!);
        child.unref();
      } catch (error) { automation.release(instance); throw error; }
      process.stdout.write(`已启动后台自动采集，间隔 ${interval / 60_000} 分钟；电脑重启后需再次启动。用 status 查看状态，stop 停止。\n`);
      break;
    }
    case '_run': {
      const instance = values.instance;
      if (!instance || automation.status()?.instance !== instance) throw new Error('自动采集实例已失效');
      // 父进程先记录 PID；后台进程复核归属后运行，退出只清理自身实例。
      process.once('SIGTERM', () => automation.stop());
      process.once('SIGINT', () => automation.stop());
      await runAutomaticSync(automation, instance, () => collector.sync());
      break;
    }
    case '_managed': {
      if (!values.directory || !collector.config() || !collector.projects().configured || !defaultTokenStore(configDir).load()) throw new Error('自动采集配置不完整，请重新配对并设置项目后运行 start');
      let instance: string | undefined;
      for (let attempt = 0; attempt < 200; attempt++) {
        try {
          instance = scheduler.activate(values.registration ?? '', interval => { const id = automation.reserve(interval); automation.attach(id, process.pid); return id; });
          break;
        } catch (failure) {
          if ((failure as NodeJS.ErrnoException).code !== 'SCHEDULER_BUSY') throw failure;
          await new Promise(resolve => setTimeout(resolve, 50));
        }
      }
      if (!instance) throw new Error('自动启动仍在变更，请重新运行 start');
      process.once('SIGTERM', () => automation.stop());
      process.once('SIGINT', () => automation.stop());
      await runAutomaticSync(automation, instance, () => collector.sync());
      break;
    }
    case 'stop': {
      const native = scheduler.status();
      const requested = native ? scheduler.requestStop(() => automation.stop()) : automation.stop();
      if (native) {
        const until = Date.now() + 180_000;
        while (automation.status() && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 250));
        if (automation.status()) throw new Error('同步仍在结束，请稍后重试 stop');
        scheduler.remove();
        process.stdout.write('自动采集已停止，登录后自启已移除。\n');
      } else process.stdout.write(requested ? '已请求停止自动采集，正在进行的同步结束后退出。\n' : '自动采集未运行。\n');
      break;
    }
    case 'logs': process.stdout.write(automation.logs()); break;
    default:
      process.stdout.write(`${HELP}\n`);
  }
} catch (error) {
  process.stderr.write(`${(error as Error).message}\n`);
  process.exitCode = 1;
}
