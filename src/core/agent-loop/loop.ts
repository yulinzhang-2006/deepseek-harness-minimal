// src/core/agent-loop/loop.ts
// ReAct 循环 v10：
// - 检索最多 N 轮（HB_MAX_ROUNDS，默认 4）→ 超预算（HB_BUDGET_MS）提前进入定稿
// - 回答用“通俗完整”的 3-5 句（结论 + 背景/口径 + 来源），不再强制压缩成裸值
// - HB_SHORT_ANSWER=1 时才启用“短答案 + 压缩轮”；HB_VERIFY=1 才启用复核轮
// - 附件解析、轨迹脱敏、seq/turn 合规、安静模式（日志走 stderr）
import { spin } from '../ui/spin.js';
import { callDeepSeek } from '../llm/deepseek.js';
import { availableTools, webSearch, hotSearch, readUrl } from '../agent/tools.js';
import { sessionMessages } from '../session/history.js';
import { record } from '../session/trace.js';
import { parseAttachments, readAttachments, redactAttachments } from '../session/attachments.js';
import chalk from 'chalk';

const MAX_ROUNDS = Number(process.env.HB_MAX_ROUNDS ?? 4);
const MAX_CALLS_PER_ROUND = 4;
const BUDGET_MS = Number(process.env.HB_BUDGET_MS ?? 120000);
const TOOL_RESULT_LIMIT = 8000;
const SHORT_ANSWER = process.env.HB_SHORT_ANSWER === '1';
const VERIFY = process.env.HB_VERIFY === '1';

// 每次调用时读环境变量：headless 入口是在 import 之后才设置 DSH_QUIET 的
const log = (...args: any[]) => (process.env.DSH_QUIET === '1' ? console.error : console.log)(...args);

function nowText(): string {
  return new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false });
}

function systemPrompt(): string {
  const year = new Date().getFullYear();
  return `你是一个能联网检索的问答助手。当前北京时间：${nowText()}（${year} 年 12 月）。

工具：
1. webSearch(query, fresh)：多引擎搜索（Bing + 360 + 360资讯 + 百度百科 + 360百科）。query 只写关键词。
2. hotSearch(platform)：实时热榜（weibo / douyin / toutiao / bilibili / baidu / all）。
3. readUrl(url)：读网页正文，摘要不够时用。

检索策略：
- 简单题（算术、常识、改写）不检索，直接答。
- 先判断题型：事实/时间/数字/人物/机构 → 直接搜关键词；“最近/最新/热点” → 先 hotSearch 再搜。
- 同一题最多检索 2 次、工具调用总数不超过 4；拿到能用的资料就作答，不要反复换词重搜。
- 关键词 2-4 个，同一句不要重复搜；每次换角度（换说法、加限定词、加年份、加 site:）。
- 遇到“X 是什么 / 什么意思 / 由来 / 出处”这类词义问题：先判断它是不是多义词。
  第一句给大众最常见的理解（口语/网络语境优先），再补其他含义（方言、专业、游戏用法等）；
  不要预设它是“梗”，也不要只搬百科的书面释义。
- 优先读权威来源正文：百度百科、政府/高校官网、主流媒体、知乎/豆瓣条目、垂直资料站；盗版影视站、营销号只当线索，不当依据。
- 同一事实尽量有 2 个独立来源；时间敏感题（最近/最新）只采用时间最新的那条结果，并写明日期。

硬性规则：
- 现在就是 ${year} 年 12 月，不要说“最新只到 2025 年”，关键词不要主动写 2025。
- 不要输出工具调用标记、JSON 或代码块。
- 回答用通俗、完整、可独立阅读的 3-5 句中文（约 80-200 字）：
  第 1 句直接给结论（包含关键实体 / 数字 / 日期；能确定精确值就给精确值，不要区间、不要写“大约”）；
  之后补 2-3 句背景与口径说明；
  最后一行写「来源：域名1、域名2」。
- 多个来源数值不一致时，正文里写清“A 口径 X，B 口径 Y”，并把最权威的一个放在第 1 句。
- 问学历/学位用标准称谓（学士·本科、硕士、博士），前置学历（如高中毕业）不写进结论句。
- 同一说法有多个候选时，只选时间线最早的那个主体，不要并列，也不要写“如果指 A 则……”。
- 最终答案与题目同语言；只输出答案正文，不输出英文草稿、自我提问或思考过程。
- 检索结果不足以确认时，用你的知识给出最可能的答案，并说明这一点。`;
}

function sanitize(s: any): string {
  return String(s ?? '')
    .replace(/<[^<>]*[｜][^<>]*>/g, '')
    .replace(/<\/?[a-zA-Z][^<>]{0,40}>/g, (m) =>
      /tool|calls|invoke|parameter|function|result/i.test(m) ? '' : m,
    )
    .replace(/[｜]/g, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function toolLabel(name: string, args: any): string {
  if (name === 'webSearch') {
    return `● web-search ${JSON.stringify({ query: args?.query ?? '', fresh: args?.fresh ?? false })}`;
  }
  if (name === 'hotSearch') return `● hot-search ${JSON.stringify({ platform: args?.platform ?? 'all' })}`;
  if (name === 'readUrl') return `● read-url ${JSON.stringify({ url: args?.url ?? '' })}`;
  return `● ${name} ${JSON.stringify(args)}`;
}

function shortName(name: string): string {
  if (name === 'webSearch') return 'web-search';
  if (name === 'hotSearch') return 'hot-search';
  if (name === 'readUrl') return 'read-url';
  return name;
}

async function runTool(name: string, args: any): Promise<string> {
  switch (name) {
    case 'webSearch':
      return await webSearch(String(args?.query ?? ''), Boolean(args?.fresh));
    case 'hotSearch':
      return await hotSearch(String(args?.platform ?? 'all'));
    case 'readUrl':
      return await readUrl(String(args?.url ?? ''));
    default:
      return `未知工具：${name}`;
  }
}

function parseArgs(raw: any): any {
  if (raw && typeof raw === 'object') return raw;
  try {
    return JSON.parse(String(raw ?? '{}'));
  } catch {
    return {};
  }
}

function shapeAnswer(raw: string): string {
  const text = sanitize(raw);
  if (!text) return '';
  return text
    .replace(/^(答案|结论)\s*[:：]\s*/i, '')
    .replace(/^【结论】\s*/, '')
    .replace(/【依据】/g, '来源：')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function firstLine(text: string): string {
  return (text.split('\n').find((l) => l.trim().length > 0) || '').trim();
}

// accuracy@1 只看第一行：去“答案：”前缀、去 ** 加粗、成对书名号/引号才脱壳、去句末标点
function cleanAnswerLine(s: string): string {
  let t = s
    .replace(/^\s*(答案|答|结论)\s*[:：]?\s*/, '')
    .replace(/\*\*/g, '')
    .trim();

  const pairs: Array<[string, string]> = [
    ['《', '》'],
    ['「', '」'],
    ['『', '』'],
    ['“', '”'],
    ['"', '"'],
  ];
  for (const [l, r] of pairs) {
    if (t.startsWith(l) && t.endsWith(r) && t.length > 2) {
      t = t.slice(1, -1).trim();
      break;
    }
  }
  return t.replace(/[。；;，,、]+$/, '').trim();
}

function confidenceOf(text: string): '高' | '中' | '低' | '未知' {
  const m = text.match(/置信度[:：]\s*(高|中|低)/);
  return (m?.[1] as any) || '未知';
}

function looksUnsure(text: string): boolean {
  return /可能|或许|大概|疑似|不确定|未确认|未核实|单一来源|存疑|无法确认/.test(text);
}

export async function runLoop(userPrompt: string): Promise<string> {
  const startedAt = Date.now();
  const systemText = systemPrompt();
  const isFirstTurn = sessionMessages.length === 0;
  if (isFirstTurn) {
    sessionMessages.push({ role: 'system', content: systemText });
    record({ turn: 0, role: 'system', content: systemText });
  }

  // 附件：![附件 1](签名链接) / [附件 2](签名链接)
  const attachments = parseAttachments(userPrompt);
  const { context: attachmentContext, briefs } = await readAttachments(attachments);
  const cleanPrompt = redactAttachments(userPrompt);
  const userContent = attachmentContext ? `${cleanPrompt}\n\n【附件材料】\n${attachmentContext}` : cleanPrompt;

  sessionMessages.push({ role: 'user', content: userContent });
  record({ turn: 1, role: 'user', content: cleanPrompt });
  briefs.forEach((b) =>
    record({ turn: 1, role: 'context', content: `附件 ${b.n}：${b.kind}`, source: `附件 ${b.n}` }),
  );

  let lastCandidate = '';
  let modelCalls = 0;

  for (let round = 1; round <= MAX_ROUNDS; round++) {
    if (Date.now() - startedAt > BUDGET_MS) {
      log(chalk.yellow(`\n⏱ 已用 ${Math.round((Date.now() - startedAt) / 1000)}s，超预算，提前进入定稿`));
      break;
    }
    modelCalls++;
    const label = `模型思考中...（第 ${round} 轮）`;
    const canSpin = process.stderr.isTTY && process.env.DSH_QUIET !== '1';
    const stopSpin = canSpin
      ? spin(label)
      : (log(chalk.gray(`\n⏳ ${label}`)), () => {});
    let data: any;
    try {
      data = await callDeepSeek(sessionMessages, availableTools);
    } catch (e: any) {
      console.error(chalk.red(`模型调用失败：${e?.message || e}`));
      record({ turn: modelCalls, role: 'assistant', content: '' });
      return lastCandidate || '';
    } finally {
      stopSpin();
    }

    if (!data?.choices?.length) {
      console.error(chalk.red('❌ 接口报错:'), JSON.stringify(data, null, 2));
      record({ turn: modelCalls, role: 'assistant', content: '' });
      return lastCandidate || '模型接口返回异常，没有得到答案。';
    }

    const aiMessage = data.choices[0].message;
    sessionMessages.push(aiMessage);

    const calls: any[] = aiMessage.tool_calls || [];
    if (calls.length === 0) {
      lastCandidate = shapeAnswer(String(aiMessage.content ?? ''));
      record({ turn: modelCalls, role: 'assistant', content: lastCandidate });
      break;
    }

    record({ turn: modelCalls, role: 'assistant', content: sanitize(aiMessage.content) });

    const plans = calls.slice(0, MAX_CALLS_PER_ROUND).map((c) => {
      const name = c?.function?.name ?? '';
      const args = parseArgs(c?.function?.arguments);
      return { call: c, name, args };
    });
    plans.forEach((p) => log(chalk.yellow(toolLabel(p.name, p.args))));

    const t0 = Date.now();
    const results = await Promise.all(
      plans.map((p) => runTool(p.name, p.args).catch((e: any) => `工具执行失败：${e?.message || e}`)),
    );
    const ms = Date.now() - t0;

    plans.forEach((p) => log(chalk.gray(`  ➜ ${shortName(p.name)} · ${ms} ms`)));

    plans.forEach((p, i) => {
      const payload = String(results[i] ?? '');
      sessionMessages.push({
        role: 'tool',
        tool_call_id: p.call.id,
        content: payload.slice(0, TOOL_RESULT_LIMIT),
      });
      record({
        turn: modelCalls,
        role: 'tool',
        name: p.name,
        arguments: p.args,
        result: payload.slice(0, 2000),
      });
    });
  }

  // ===== 定稿轮：通俗完整答案 =====
  sessionMessages.push({
    role: 'user',
    content:
      '【定稿】检索结束，不要再调用任何工具。请直接回答用户的问题，要求：\n' +
      '1) 3-5 句通俗完整的中文（80-200 字）：第 1 句直接给结论（具体值），后面补背景和口径；\n' +
      '2) 最后一行用「来源：域名1、域名2」列 1-2 个来源；\n' +
      '3) 多个来源数值不一致时正文说明，最权威的放最前面；\n' +
      '4) 不要再调用工具，不要输出「依据/置信度」标签或工具调用标记。' +
      (lastCandidate ? `\n（供参考：你在检索中给过的中间结论是「${lastCandidate.slice(0, 300)}」，可修正后采用。）` : ''),
  });
  modelCalls++;
  const canSpin2 = process.stderr.isTTY && process.env.DSH_QUIET !== '1';
  const stopSpin2 = canSpin2
    ? spin('正在定稿 · 整理小笔记')
    : (log(chalk.yellow('\n📝 正在定稿（不再检索）...')), () => {});
  let final: any = null;
  try {
    final = await callDeepSeek(sessionMessages);
  } catch (e: any) {
    console.error(chalk.red(`定稿调用失败：${e?.message || e}`));
  } finally {
    stopSpin2();
  }
  let answer = redactAttachments(shapeAnswer(final?.choices?.[0]?.message?.content) || lastCandidate);

  if (!answer || /^(没查到|无法确定|不知道)/.test(answer)) {
    answer = '无法从检索结果确认该问题的答案（检索未命中）。';
  }

  record({ turn: modelCalls, role: 'assistant', content: answer });

  // ===== 复核轮（默认关闭，HB_VERIFY=1 才启用）=====
  const conf = confidenceOf(answer);
  const unsure = looksUnsure(answer) || conf === '低' || conf === '未知';
  if (VERIFY && unsure && answer && !/^无法从检索结果确认/.test(answer)) {
    const q = firstLine(answer).slice(0, 60) || firstLine(cleanPrompt).slice(0, 60);
    log(chalk.yellow(`\n🔎 复核一次：${q}`));
    try {
      const check = await webSearch(q);
      record({ turn: modelCalls, role: 'context', content: `复核检索：${q}`, source: '复核检索' });
      sessionMessages.push({
        role: 'user',
        content:
          '【复核】以下是针对你的答案再次检索到的结果。请核对：一致就保留答案；冲突就用新证据改正。\n' +
          check.slice(0, 5000) +
          '\n\n请重新输出定稿（要求同上：通俗完整的 3-5 句 + 来源行）。',
      });
      modelCalls++;
      const revised = await callDeepSeek(sessionMessages);
      const fixed = redactAttachments(shapeAnswer(revised?.choices?.[0]?.message?.content) || '');
      if (fixed && !/^无法从检索结果确认/.test(fixed)) {
        answer = fixed;
        record({ turn: modelCalls, role: 'assistant', content: answer });
      }
    } catch (e: any) {
      log(chalk.gray(`  ➜ 复核跳过：${e?.message || e}`));
    }
  }

  // ===== 短答案模式（默认关闭，HB_SHORT_ANSWER=1 才启用）=====
  if (SHORT_ANSWER) {
    let only = cleanAnswerLine(firstLine(answer));
    const looksSentence = only.length > 18 || /[是为：:，,]/.test(only) || /作者|上映|发布|获得|当选|共有/.test(only);
    if (!only || looksSentence) {
      try {
        modelCalls++;
        const squeezed = await callDeepSeek([
          {
            role: 'system',
            content:
              '你是答案压缩器。只输出最终答案本身，不要任何解释、括号、引号或修饰语。' +
              '规则：人物/作品只写名称；日期统一写 YYYY-MM-DD；数字只写数字（必要单位保留）；' +
              '多个答案用“、”分隔；禁止出现“是/为/包括/等/根据/可能”。',
          },
          {
            role: 'user',
            content: `问题：${cleanPrompt}\n草稿：${answer.slice(0, 600)}\n只输出答案本身。`,
          },
        ]);
        const s = cleanAnswerLine(shapeAnswer(squeezed?.choices?.[0]?.message?.content) || '');
        if (s && s.length <= 40 && !/无法|不确定|没查到/.test(s)) {
          only = s;
          log(chalk.gray(`  ➜ 已压缩为：${only}`));
        }
      } catch (e: any) {
        log(chalk.gray(`  ➜ 压缩跳过：${e?.message || e}`));
      }
    }
    if (only) answer = only;
  }

  log(`\n● ${answer}\n`);
  record({ turn: modelCalls, role: 'assistant', content: answer });
  return answer;
}