// src/core/ui/spin.ts
// 等待动画：单行原地刷新，不刷屏
import chalk from 'chalk';

export function setHamsterState(_s: string): void {
  /* 不联动桌宠 */
}

export function spin(label: string): () => void {
  // HB_NO_SPIN=1：只打一行静态提示
  if (process.env.HB_NO_SPIN === '1') {
    console.log(chalk.gray(`⏳ ${label}`));
    return () => {};
  }
  if (process.env.DSH_QUIET === '1' || !process.stderr.isTTY) return () => {};

  const frames = ['🐹', '🐹 🌰', '🐹', '🐹 🍂'];
  let i = 0;
  const timer = setInterval(() => {
    process.stderr.write(`\r\x1b[2K${frames[i++ % frames.length]} ${chalk.hex('#e8c39e')(label)}`);
  }, 150);
  return () => {
    clearInterval(timer);
    process.stderr.write('\r\x1b[2K');
  };
}