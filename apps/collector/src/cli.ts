#!/usr/bin/env node
import { existsSync, statSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { parseArgs } from 'node:util';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { AutomationState, parseInterval, runAutomaticSync } from './automation.js';
import { Collector } from './collector.js';
import { claimHookTrigger, installClaudeHook, uninstallClaudeHook } from './hooks.js';
import { installCollectorSkill } from './skill.js';
import { defaultTokenStore } from './token-store.js';
import { NativeScheduler } from './scheduler.js';

const HELP = `boss-collector：汇总本机 Claude Code、Codex 用量并上传到 BOSS AI

  setup <配对码> --server <地址> [--projects <目录1,目录2>|--all] [--every 15m] [--no-hook] [--session] [--yes]
                                                    一键完成配对、选目录、装 Skill/Hook、首次同步与开机自启
  discover [--since YYYY-MM-DD] [--json]            只读探测本机近 30 天出现过的项目目录（不上传）
  pair <配对码> --server <地址> [--name <设备名>]   绑定设备（配对码在网页“AI 工作台采集”生成）
  scan [--since YYYY-MM-DD]                         本地预览将要上传的内容与三层过滤计数，不发送
  sync [--since YYYY-MM-DD] [--full]                增量上传；--full 忽略本地记录全部重传
  status                                            查看配对、策略版本、心跳与自动同步状态
  prompts on|off                                    开启或关闭首条指令摘要上传
  projects list                                     查看本机采集目录
  projects add|remove <目录>                         添加或移除项目（含子目录）
  projects clear                                    清空清单，暂停所有项目采集
  projects all                                      明确允许所有项目
  skill install codex|claude                         安装配套 Skill
  hook install|uninstall claude                     安装或移除 Claude Code 准实时触发 Hook
  start [--every 15m] [--session]                    自动同步；macOS/Windows/Linux(systemd) 默认登录后自启
  stop                                              请求停止后台同步
  logs                                              查看最近 50 行自动同步日志

只上传 Token 统计、项目目录名和脱敏截断的首条指令摘要；对话原文、完整磁盘路径与文件内容不离开本机。`;

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    server: { type: 'string' }, name: { type: 'string' }, since: { type: 'string' }, full: { type: 'boolean' },
    help: { type: 'boolean', short: 'h' }, every: { type: 'string' }, instance: { type: 'string' },
    registration: { type: 'string' }, session: { type: 'boolean' }, directory: { type: 'string' },
    'source-home': { type: 'string' }, 'token-store': { type: 'string' },
    json: { type: 'boolean' }, projects: { type: 'string', multiple: true }, all: { type: 'boolean' },
    yes: { type: 'boolean' }, 'no-hook': { type: 'boolean' },
  },
});

const managed = positionals[0] === '_managed';
const configDir = managed && values.directory ? values.directory : process.env.BOSS_COLLECTOR_HOME ?? join(homedir(), '.boss-collector');
if (managed && values['token-store']) process.env.BOSS_COLLECTOR_TOKEN_STORE = values['token-store'];
const sourceHome = managed && values['source-home'] ? values['source-home'] : process.env.BOSS_COLLECTOR_SOURCE_HOME ?? homedir();
const collector = new Collector({ configDir, sourceHome, tokens: defaultTokenStore(configDir) });
const automation = new AutomationState(configDir);
const scheduler = new NativeScheduler({ platform: process.platform, home: homedir(), directory: configDir, node: process.execPath, cli: process.argv[1]!, execArgs: process.execArgv, environment: process.env });
const since = values.since ? new Date(`${values.since}T00:00:00+08:00`) : undefined;
const tokens = (value: number) => (value >= 1e8 ? `${(value / 1e8).toFixed(2)} 亿` : value >= 1e4 ? `${(value / 1e4).toFixed(1)} 万` : String(value));

function showProjects() {
  const policy = collector.policyState().policy;
  if (policy.mode === 'keywords') {
    process.stdout.write(`采集范围：全局工作关键词模式（${policy.globalIncludeKeywords.length} 个关键词）\n`);
    return;
  }
  const selection = collector.projects();
  process.stdout.write(selection.mode === 'all' ? `采集范围：全部项目${selection.configured ? '' : '（原有默认，请显式设置后启动自动同步）'}\n`
    : selection.directories.length ? `采集范围：指定项目（含子目录）\n${selection.directories.map(path => `  ${path}`).join('\n')}\n` : '采集范围：空清单，不采集任何项目\n');
}

async function startAutomation(interval: number, sessionOnly: boolean): Promise<string> {
  if (automation.status()) return '自动采集已在运行';
  if (!sessionOnly && scheduler.supported) {
    scheduler.install(interval);
    return `已启动自动采集，间隔 ${interval / 60_000} 分钟，登录后自启已启用。用 stop 停止并移除自启。`;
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
  return `已启动后台自动采集，间隔 ${interval / 60_000} 分钟；电脑重启后需再次启动。用 status 查看状态，stop 停止。`;
}

try {
  const [command, argument, detail] = values.help ? [] : positionals;
  const counts: Readonly<Record<string, number>> = {
    setup: 2, discover: 1, pair: 2, scan: 1, sync: 1, status: 1, prompts: 2,
    projects: argument === 'add' || argument === 'remove' ? 3 : 2,
    skill: 3, hook: 3, 'hook-trigger': 1, _hook_sync: 1, start: 1, _run: 1, _managed: 1, stop: 1, logs: 1,
  };
  if (command && !(command in counts)) throw new Error('未知命令，请运行 --help 查看可用命令');
  if (command && positionals.length !== counts[command]) throw new Error('参数数量不正确，请运行 --help 查看命令用法');
  const allowed: Readonly<Record<string, readonly string[]>> = {
    setup: ['server', 'name', 'projects', 'all', 'every', 'no-hook', 'session', 'yes'],
    discover: ['since', 'json'],
    pair: ['server', 'name'],
    scan: ['since'],
    sync: ['since', 'full'],
    start: ['every', 'session'],
    _run: ['instance'],
    _managed: ['registration', 'directory', 'source-home', 'token-store'],
    'hook-trigger': [],
    _hook_sync: [],
  };
  if (!values.help) for (const key of Object.keys(values)) {
    if (key !== 'help' && !allowed[command ?? '']?.includes(key)) throw new Error(`当前命令不支持 --${key}`);
  }
  if (!values.help && values.since && (!/^\d{4}-\d{2}-\d{2}$/.test(values.since)
    || !Number.isFinite(Date.parse(`${values.since}T00:00:00Z`))
    || new Date(`${values.since}T00:00:00Z`).toISOString().slice(0, 10) !== values.since)) throw new Error('日期应为有效的 YYYY-MM-DD');

  switch (command) {
    case 'discover': {
      const items = await collector.discoverProjects(since ? { since } : {});
      if (values.json) {
        process.stdout.write(`${JSON.stringify({ projects: items }, null, 2)}\n`);
      } else if (!items.length) {
        process.stdout.write('近 30 天未发现 Codex 或 Claude Code 本地会话项目。\n');
      } else {
        process.stdout.write(`发现 ${items.length} 个本地项目：\n`);
        items.forEach((item, index) => {
          process.stdout.write(`  [${index + 1}] ${item.displayName}（会话 ${item.sessionCount}）  ${item.path}\n`);
        });
      }
      break;
    }
    case 'setup': {
      if (!argument || !values.server) throw new Error('用法：boss-collector setup <配对码> --server <地址> [--projects <目录1,目录2>|--all] [--yes]');
      const rawProjects = values.projects ?? [];
      if (rawProjects.length && values.all) throw new Error('--projects 与 --all 不能同时指定');
      const interval = parseInterval(values.every ?? '15m');
      // 先在消耗一次性配对码之前校验参数与目标目录存在，避免配对码白白作废。
      const requestedDirs = rawProjects
        .flatMap(entry => entry.split(','))
        .map(item => item.trim())
        .filter(Boolean);
      if (rawProjects.length && !requestedDirs.length) throw new Error('--projects 至少需要一个有效目录');
      for (const dir of requestedDirs) {
        const expanded = resolve(dir === '~' ? homedir() : dir.startsWith('~/') ? join(homedir(), dir.slice(2)) : dir);
        if (!existsSync(expanded) || !statSync(expanded).isDirectory()) {
          throw new Error(`请选择存在且可读取的项目目录：${dir}`);
        }
      }
      const preDiscovered = !values.all && !requestedDirs.length ? await collector.discoverProjects() : [];
      if (!values.all && !requestedDirs.length && (values.yes || !process.stdin.isTTY) && !preDiscovered.length) {
        throw new Error('未发现本地项目，请用 --projects <目录> 指定项目或用 --all 允许全部项目');
      }

      const paired = await collector.pair({ code: argument, server: values.server, name: values.name ?? hostname() });
      process.stdout.write(`1/5 已绑定：${paired.org} · ${paired.member}\n`);

      // 2. 选择项目目录
      if (values.all) {
        collector.allowAllProjects();
        process.stdout.write('2/5 采集范围：已允许全部项目（后续可在网页后台按项目开关或配置排除词）\n');
      } else if (requestedDirs.length) {
        collector.clearProjects();
        for (const dir of requestedDirs) collector.addProject(dir);
        process.stdout.write(`2/5 采集范围：已选 ${collector.projects().directories.length} 个项目目录\n`);
      } else {
        const discovered = preDiscovered;
        if (values.yes || !process.stdin.isTTY) {
          collector.clearProjects();
          for (const item of discovered) {
            try { collector.addProject(item.path); } catch { /* 跳过已不存在的旧目录 */ }
          }
          process.stdout.write(`2/5 采集范围：已自动纳入发现的 ${collector.projects().directories.length} 个项目（可在网页后台随时开关）\n`);
        } else if (!discovered.length) {
          collector.clearProjects();
          process.stdout.write('2/5 暂未发现本地项目，已设为空清单；后续可运行 projects add 或在网页勾选。\n');
        } else {
          process.stdout.write('发现以下本地项目：\n');
          discovered.forEach((item, index) => process.stdout.write(`  [${index + 1}] ${item.displayName}（会话 ${item.sessionCount}）  ${item.path}\n`));
          const rl = createInterface({ input: process.stdin, output: process.stdout });
          try {
            const answer = (await rl.question('输入要采集的编号（逗号分隔，回车默认全选以上项目，输入 none 暂不选）：')).trim();
            collector.clearProjects();
            if (answer.toLowerCase() !== 'none') {
              const picks = answer ? answer.split(/[,\s]+/).map(n => Number(n) - 1).filter(i => Number.isInteger(i) && i >= 0 && i < discovered.length)
                : discovered.map((_, index) => index);
              for (const index of picks) {
                try { collector.addProject(discovered[index]!.path); } catch { /* 跳过不可读目录 */ }
              }
            }
            process.stdout.write(`2/5 采集范围：已选 ${collector.projects().directories.length} 个项目\n`);
          } finally { rl.close(); }
        }
      }

      // 3. 自动安装 Skill（检测到哪款工作台就装哪款）
      const installedSkills: string[] = [];
      for (const [tool, marker] of [['codex', '.codex'], ['claude', '.claude']] as const) {
        if (existsSync(join(sourceHome, marker)) || existsSync(join(homedir(), marker))) {
          try {
            installCollectorSkill(tool, homedir());
            installedSkills.push(tool);
          } catch { /* 已有自定义同名 Skill 时保留用户修改 */ }
        }
      }
      process.stdout.write(`3/5 配套 Skill：${installedSkills.length ? `已安装（${installedSkills.join('、')}）` : '未检测到本地工作台目录，可稍后用 skill install 安装'}\n`);

      // 4. 自动安装 Claude Code 准实时 Hook
      if (!values['no-hook'] && (existsSync(join(sourceHome, '.claude')) || existsSync(join(homedir(), '.claude')))) {
        try {
          installClaudeHook(homedir());
          process.stdout.write('4/5 准实时 Hook：已为 Claude Code 配置非阻塞自动触发（60 秒冷却防抖）\n');
        } catch (hookError) {
          process.stdout.write(`4/5 准实时 Hook：已跳过（${(hookError as Error).message}）\n`);
        }
      } else {
        process.stdout.write('4/5 准实时 Hook：已跳过（后台定时同步仍自动保障）\n');
      }

      // 5. 首轮同步 + 启动自启
      const syncResult = await collector.sync({ syncIntervalMinutes: interval / 60_000, forceHeartbeat: true });
      const startMessage = await startAutomation(interval, Boolean(values.session));
      process.stdout.write(`5/5 首轮同步完成（会话 ${syncResult.sessions}，用量 ${syncResult.usageRows}）；${startMessage}\n`);
      break;
    }
    case 'pair': {
      if (!argument || !values.server) throw new Error('用法：boss-collector pair <配对码> --server <地址>');
      const result = await collector.pair({ code: argument, server: values.server, name: values.name ?? hostname() });
      process.stdout.write(`已绑定：${result.org} · ${result.member}\n`);
      break;
    }
    case 'scan': {
      const preview = await collector.scan(since ? { since } : {});
      process.stdout.write(`会话 ${preview.summary.sessions} 个，用量 ${preview.summary.usageRows} 行；Codex ${tokens(preview.summary.tokens.codex ?? 0)}，Claude Code ${tokens(preview.summary.tokens.claude_code ?? 0)}\n`);
      const stats = preview.filterStats;
      if (stats.skippedByProject || stats.skippedByExcludeKeyword || stats.skippedByIncludeKeyword) {
        process.stdout.write(`本地筛选：共扫描 ${stats.totalScanned}，目录排除 ${stats.skippedByProject}，排除词拦截 ${stats.skippedByExcludeKeyword}，未命中工作词 ${stats.skippedByIncludeKeyword}\n`);
      }
      for (const sample of preview.samples) process.stdout.write(`  ${sample.tool}  ${sample.project}  ${sample.promptSummary ?? '（无上传摘要）'}\n`);
      if (preview.parseErrors) process.stdout.write(`日志解析异常 ${preview.parseErrors} 个，会在下次扫描重试。\n`);
      break;
    }
    case 'sync': {
      const result = await collector.sync({ ...(since ? { since } : {}), full: Boolean(values.full), forceHeartbeat: true });
      process.stdout.write(`已上传会话 ${result.sessions} 个、用量 ${result.usageRows} 行${result.rejected ? `；被拒 ${result.rejected} 条：${result.reasons.join('、')}` : ''}\n`);
      if (result.rejected) process.exitCode = 2;
      if (result.parseErrors) { process.stdout.write(`日志解析异常 ${result.parseErrors} 个，请检查工作台日志格式；下次同步会重试。\n`); process.exitCode = 2; }
      break;
    }
    case 'status': {
      const status = collector.status();
      process.stdout.write(status.paired
        ? `已绑定 ${status.org} · ${status.member}（${status.device}，v${status.collectorVersion}）\n服务器 ${status.server}\n最近同步 ${status.lastSyncAt ?? '尚未同步'}，最近心跳 ${status.lastHeartbeatAt ?? '尚未上报'}，跟踪会话 ${status.trackedSessions} 个\n指令摘要上传：${status.uploadPrompts ? '开启' : '关闭'}；远端策略 v${status.policyVersion}（排除词 ${status.excludeKeywordsCount}，混杂目录规则 ${status.mixedRulesCount}）\n`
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
    case 'hook': {
      if ((argument !== 'install' && argument !== 'uninstall') || detail !== 'claude') throw new Error('用法：hook install|uninstall claude');
      if (argument === 'install') {
        const res = installClaudeHook(homedir());
        process.stdout.write(`已安装 Claude Code 自动触发 Hook：${res.file}\n`);
      } else {
        const res = uninstallClaudeHook(homedir());
        process.stdout.write(res.removed ? `已移除 Claude Code 自动触发 Hook：${res.file}\n` : '未检测到需要移除的 BOSS AI Hook\n');
      }
      break;
    }
    case 'hook-trigger': {
      // 严禁输出 stdout，严禁阻塞终端，恒以 exit 0 退出。
      try {
        if (!collector.config() || !defaultTokenStore(configDir).load()) break;
        if (!claimHookTrigger(configDir)) break;
        const child = spawn(process.execPath, [...process.execArgv, process.argv[1]!, '_hook_sync'], {
          detached: true, stdio: 'ignore', windowsHide: true, env: process.env,
        });
        child.unref();
      } catch { /* 静默吞掉异常，绝不影响员工 AI 终端 */ }
      break;
    }
    case '_hook_sync': {
      try {
        const running = automation.status();
        const result = await collector.sync({ syncIntervalMinutes: running ? running.intervalMs / 60_000 : null });
        if (result.sessions > 0 || result.rejected > 0) {
          automation.log(`[hook] 会话 ${result.sessions}，用量 ${result.usageRows}，拒绝 ${result.rejected}`);
        }
      } catch { /* 忙锁或离线由定时任务兜底 */ }
      break;
    }
    case 'start': {
      if (!collector.config() || !defaultTokenStore(configDir).load()) throw new Error('请先配对设备后启动自动同步');
      const policy = collector.policyState().policy;
      const keywordsReady = policy.mode === 'keywords' && policy.globalIncludeKeywords.length > 0;
      if (!collector.projects().configured && !keywordsReady) throw new Error('请先用 projects add 选择项目，或用 projects all 明确允许所有项目');
      const interval = parseInterval(values.every ?? '15m');
      if (automation.status()) throw new Error('自动采集已在运行，请先运行 stop');
      const message = await startAutomation(interval, Boolean(values.session));
      process.stdout.write(`${message}\n`);
      break;
    }
    case '_run': {
      const instance = values.instance;
      if (!instance || automation.status()?.instance !== instance) throw new Error('自动采集实例已失效');
      const intervalMinutes = Math.round((automation.status()?.intervalMs ?? 900_000) / 60_000);
      process.once('SIGTERM', () => automation.stop());
      process.once('SIGINT', () => automation.stop());
      await runAutomaticSync(automation, instance, () => collector.sync({ syncIntervalMinutes: intervalMinutes }));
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
      const intervalMinutes = Math.round((automation.status()?.intervalMs ?? 900_000) / 60_000);
      process.once('SIGTERM', () => automation.stop());
      process.once('SIGINT', () => automation.stop());
      await runAutomaticSync(automation, instance, () => collector.sync({ syncIntervalMinutes: intervalMinutes }));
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
