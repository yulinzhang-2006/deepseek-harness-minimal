// src/core/index.ts
// TUI 入口 v6：秋日棕系 · 动态像素仓鼠
import dotenv from 'dotenv';
dotenv.config({ override: true });
import inquirer from 'inquirer';
import boxen from 'boxen';
import chalk from 'chalk';
import { runLoop } from './agent-loop/loop.js';
import { hamsterLines } from './ui/hamster.js';

const MODEL = process.env.DSH_MODEL || 'deepseek/deepseek-flash';
const NO_ANIM = process.env.DSH_NO_ANIM === '1' || !process.stdout.isTTY;

const C = {
  leaf: (s: string) => chalk.hex('#d9822b')(s),
  brown: (s: string) => chalk.hex('#8b5e3c')(s),
  wheat: (s: string) => chalk.hex('#e8c39e')(s),
  cream: (s: string) => chalk.hex('#f2d9b8')(s),
  green: (s: string) => chalk.hex('#9ccf7a')(s),
  title: (s: string) => chalk.hex('#e8a65f')(s),
};

function clock(): string {
  return new Date().toLocaleTimeString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false });
}

function banner(): string {
  const inner = [
    hamsterLines(0).join('\n'),
    '',
    C.leaf('DSH · DeepSeek') + C.cream('  秋日仓鼠在线 🍂'),
    C.wheat('问点什么，我去搜；找回来的东西会带着资料来源。'),
    '',
    C.brown('──────────────────────────────────────'),
    C.brown(`${MODEL} · 就绪 · ${clock()} · exit 退出 · Ctrl+C 中断`),
  ].join('\n');

  return boxen(inner, {
    padding: { top: 1, bottom: 1, left: 2, right: 2 },
    margin: { top: 1, bottom: 0, left: 0, right: 0 },
    borderStyle: 'round',
    borderColor: '#b07a45',
    title: C.title(' 🍂 秋日仓鼠 · agent-harness 🍂 '),
    titleAlignment: 'center',
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function clearBlock(n: number): void {
  process.stdout.write(`\x1b[${n - 1}A`);
  for (let i = 0; i < n; i++) {
    process.stdout.write('\x1b[2K' + (i < n - 1 ? '\n' : ''));
  }
  process.stdout.write(`\x1b[${n - 1}A\r`);
}

async function intro(): Promise<void> {
  if (NO_ANIM) {
    console.log(banner());
    return;
  }

  // 落叶飘落
  for (const f of ['🍂', ' 🍁', '  🍂', '   🍁', '    🌰']) {
    process.stdout.write(`\r\x1b[2K${C.leaf(f)}`);
    await sleep(70);
  }
  process.stdout.write('\r\x1b[2K');

  // 仓鼠原地动画：眨眼 / 咀嚼（约 1.5 秒）
  const art = hamsterLines(0);
  const N = art.length;
  for (let f = 0; f < 10; f++) {
    if (f > 0) process.stdout.write(`\x1b[${N - 1}A`);
    const lines = hamsterLines(f);
    lines.forEach((line, i) => {
      process.stdout.write('\x1b[2K' + line + (i < lines.length - 1 ? '\n' : ''));
    });
    await sleep(160);
  }
  clearBlock(N);

  // 边框逐行展开
  for (const line of banner().split('\n')) {
    console.log(line);
    await sleep(16);
  }
}

async function outro(secs: number): Promise<void> {
  if (!NO_ANIM) {
    for (const t of ['🍂  ', '🍂  🍁', '🍂  🍁  🌰']) {
      process.stdout.write(`\r\x1b[2K${C.leaf(t)}`);
      await sleep(55);
    }
    process.stdout.write('\r\x1b[2K');
  }
  const w = Math.max(40, Math.min(64, (process.stdout.columns || 60) - 2));
  console.log(C.brown('─'.repeat(w)));
  console.log(
    C.wheat(`  🐹 ${MODEL} · 用时 ${secs}s · ${clock()} `) + C.green('● 就绪') + C.brown(' · 输入下一条或 exit'),
  );
  const tips = [
    '仓鼠把答案收进树洞里了 🍂',
    '🍁 想追问就继续敲；输入 exit 让仓鼠去冬眠。',
    '🌰 来源比结论更值得多看一眼。',
  ];
  console.log(C.brown('  ' + tips[Math.floor(Math.random() * tips.length)]));
  console.log('');
}

async function main(): Promise<void> {
  await intro();

  process.on('SIGINT', () => {
    console.log('\n' + C.leaf('🍂 仓鼠抱紧橡果，回树洞冬眠了。'));
    process.exit(0);
  });

  for (;;) {
    const { userInput } = await inquirer.prompt([
      {
        type: 'input',
        name: 'userInput',
        prefix: chalk.hex('#d9a066')('🐹'),
        message: chalk.hex('#f3d9b8')('问问仓鼠：'),
        suffix: C.brown(' (exit 退出)'),
      },
    ]);

    const text = String(userInput ?? '').trim();
    if (!text) continue;
    if (/^(exit|quit|q)$/i.test(text)) {
      console.log(C.leaf('🍂 仓鼠抱紧橡果，回树洞冬眠了。'));
      break;
    }

    console.log(C.wheat(`\n🍁 收到：${text}`));
    const t0 = Date.now();
    try {
      await runLoop(text);
    } catch (e: any) {
      console.error(chalk.red(`\n✖ 出错了：${e?.message || e}`));
    }
    await outro((Date.now() - t0) / 1000);
  }
}

main().catch((e) => {
  console.error(chalk.red(e));
  process.exit(1);
});