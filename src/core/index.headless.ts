// src/core/index.headless.ts
// harness-bench 接入入口（严格按《接入 Agent》文档实现）：
//   <程序> --baseurl <模型地址> --key <临时凭据> prompt "<完整提示词>"
import dns from 'node:dns';
dns.setDefaultResultOrder('ipv4first');
import 'dotenv/config';
import path from 'node:path';
import { runLoop } from './agent-loop/loop.js';
import { record, resetTrace, traceCount, writeTrace } from './session/trace.js';
process.env.DSH_QUIET = '1'; // 进度日志全部走 stderr

type Cli = { baseUrl: string; key: string; prompt: string };

function parseCli(argv: string[]): Cli {
  let baseUrl = '';
  let key = '';
  let prompt = '';
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--baseurl') {
      baseUrl = argv[++i] ?? '';
    } else if (a === '--key') {
      key = argv[++i] ?? '';
    } else if (a === 'prompt') {
      prompt = argv[++i] ?? '';
    } else if (!prompt && !a.startsWith('--')) {
      prompt = a;
    }
  }
  return { baseUrl, key, prompt };
}

function emit(payload: { answer: string; outputs: any[]; trace: string }): void {
  process.stdout.write('<hb_result>\n' + JSON.stringify(payload) + '\n</hb_result>\n');
}

async function main(): Promise<void> {
  const { baseUrl, key, prompt } = parseCli(process.argv.slice(2));

  if (baseUrl) process.env.DEEPSEEK_BASE_URL = baseUrl;
  if (key) process.env.DEEPSEEK_API_KEY = key;
  const effectiveKey = process.env.DEEPSEEK_API_KEY || '';
  if (!effectiveKey) {
    console.error('没有可用的 key：--key 为空，且 .env 里也没有 DEEPSEEK_API_KEY。');
    process.exit(2);
  }
  if (!/^[\x20-\x7E]+$/.test(effectiveKey)) {
    console.error(
      '--key 里含非 ASCII 字符（通常说明你用了占位符，例如 sk-你的key）。HTTP 头不能带中文，请换成真实 key。',
    );
    process.exit(2);
  }
  if (/your|placeholder|xxx+/i.test(effectiveKey)) {
    console.error('⚠️ 当前 key 看起来是占位符。bench 会传真实临时凭据；本地自测请换成真实 key。');
  }

  // 跑分时强制使用 Runner 下发的地址与凭据，避免误用 .env 里的本地网关
  if (process.env.HB_REQUIRE_ARGS === '1' && (!baseUrl || !key)) {
    console.error('HB_REQUIRE_ARGS=1：必须由 Runner 传入 --baseurl 与 --key。');
    process.exit(2);
  }


  if (!prompt.trim()) {
    console.error('没有收到 prompt（题目）。');
    process.exit(2);
  }

  const limitMs = Number(process.env.DSH_TIMEOUT_MS ?? 240000);
  const watchdog = setTimeout(() => {
    console.error(`⏱ 超时（${limitMs} ms），强制退出`);
    process.exit(3);
  }, limitMs);
  watchdog.unref?.();

  resetTrace();

  let answer = '';
  try {
    answer = await runLoop(prompt);
  } catch (e: any) {
    console.error(`运行失败：${e?.stack || e?.message || e}`);

    // 连一条轨迹都没有 = 根本没跑起来 → 按文档要求非零退出
    if (traceCount() === 0) process.exit(1);

    // 有轨迹（说明已经开跑了）→ 写清原因，并交一个“失败说明”的答案，避免整题 output_error
    try {
      record({ turn: 998, role: 'assistant', content: `运行失败：${String(e?.message || e).slice(0, 200)}` });
      writeTrace(path.resolve(process.cwd(), 'hb_trace.jsonl'));
    } catch {
      /* 轨迹写不出来也不影响提交 */
    }
    answer = `本题运行失败：${String(e?.message || e).slice(0, 120)}`;
  }

  let tracePath = '';
  try {
    tracePath = writeTrace(path.resolve(process.cwd(), 'hb_trace.jsonl'));
  } catch (e: any) {
    console.error(`轨迹写入失败：${e?.message || e}`);
    process.exit(4);
  }

  clearTimeout(watchdog);
  const finalAnswer = String(answer || '').trim() || '本题运行失败，未能得到答案。';
  emit({ answer: finalAnswer, outputs: [], trace: tracePath });
  process.exit(0);
}

main().catch((e) => {
  console.error(`未捕获异常：${e?.stack || e}`);
  process.exit(1);
});