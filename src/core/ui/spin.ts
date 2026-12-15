// src/core/ui/spin.ts
// 等待动画：在终端原地播放“仓鼠眨眼/咀嚼”帧；非 TTY 或 DSH_QUIET 时自动跳过
import chalk from 'chalk';
import { hamsterLines, HAMSTER_FRAME_COUNT, HAMSTER_HEIGHT } from './hamster.js';

export function spin(label: string): () => void {
  if (process.env.DSH_QUIET === '1' || !process.stderr.isTTY) return () => {};

  const N = 1 + HAMSTER_HEIGHT; // 标题行 + 仓鼠行数
  let i = 0;
  let first = true;
  const t0 = Date.now();

  const draw = () => {
    const dots = '.'.repeat((i % 3) + 1);
    const secs = ((Date.now() - t0) / 1000).toFixed(0);
    const header =
      chalk.hex('#f2d9b8')('  🐹 ') +
      chalk.hex('#e8c39e')(`${label} · 翻找小仓库${dots} `) +
      chalk.hex('#b07a45')(`${secs}s`);
    const block = [header, ...hamsterLines(i % HAMSTER_FRAME_COUNT)];

    if (!first) process.stderr.write(`\x1b[${N - 1}A`);
    block.forEach((line, idx) => {
      process.stderr.write('\x1b[2K' + line + (idx < block.length - 1 ? '\n' : ''));
    });
    first = false;
    i++;
  };

  draw();
  const timer = setInterval(draw, 150);

  return () => {
    clearInterval(timer);
    process.stderr.write(`\x1b[${N - 1}A`);
    for (let k = 0; k < N; k++) {
      process.stderr.write('\x1b[2K' + (k < N - 1 ? '\n' : ''));
    }
    process.stderr.write(`\x1b[${N - 1}A\r`);
  };
}