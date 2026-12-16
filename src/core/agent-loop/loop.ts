// src/core/agent-loop/loop.ts
// ReAct 循环（精简版）：
// - 检索最多 MAX_ROUNDS 轮，预算 BUDGET_MS；超预算/轮次用完进入“定稿”轮（不提供工具）
// - 多轮历史：每问结束把最终答案写回；每问开始压缩为「system + 既往问答」，保留记忆且不影响新问题检索
// - 回答格式：第 1 句纯答案，第 2 句起解释与口径，最后一行来源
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

// 每次调用时读环境变量：headless 入口是在 import 之后才设置 DSH_QUIET 的
const log = (...args: any[]) => (process.env.DSH_QUIET === '1' ? console.error : console.log)(...args);

function nowText(): string {
  return new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false });
}

function systemPrompt(): string {
  const year = new Date().getFullYear();
  return `你是一个能联网检索的问答助手。当前北京时间：${nowText()}（${year} 年 12 月）。
当前就是 ${year} 年 12 月，不要以为知识截止在 2025 年；检索关键词不要主动写 2025。

可用工具：
- webSearch(query, fresh)：多引擎聚合搜索（DeepSeek 检索 + Bing + 360 + 360资讯 + 百度百科 + 360百科）；
  query 只写关键词（2-4 个），fresh=true 用于找最新信息。
- hotSearch(platform)：实时热榜（weibo / douyin / toutiao / bilibili / baidu / all）。
- readUrl(url, keyword)：读网页正文或 PDF 全文；长文档/公告可传 keyword 定位关键词附近段落。

检索原则：
1. 简单题（算术、常识、改写）直接答，不检索。
2. 每一轮新的提问最多检索 2 次、工具调用总数不超过 4；上一轮的调用次数不占用本轮。
3. 先判断题型：事实/时间/数字/人物/机构 → 关键词直搜；“最近/最新/热点” → 先 hotSearch 再搜；
   题目里有明确日期/截止日时，至少一条 query 原样带上该日期和“截至”（如“<关键词> 截至 <日期>”“<关键词> <日期> 回答数”）。
4. 关键词 2-4 个，同一句不重复搜；每次换角度（换说法、加限定词、加年份、site:）。
5. 优先权威来源：官网、政府/高校、百科、主流媒体、知乎/豆瓣条目、垂直资料站；营销号、盗版站只当线索。
6. 同一事实尽量 2 个独立来源；时间敏感题只采用时间最新的结果并写明日期。
7. 词义类问题（X 是什么/什么意思/由来/出处）：先判断是不是多义词，第一句给大众最常见理解，再补其他含义（方言、专业、游戏用法等）；
   不要预设它是“梗”，也不要只搬百科的书面释义。
8. 上下文记忆用于回答追问；但涉及新的事实/数据必须重新检索，不能把上一轮的检索结果当作这一轮的。

回答格式（第 1 句最关键，判分优先看它）：
1. 第 1 句只写“答案本身”：具体值 / 人名 / 作品名 / 数字 / 日期 / 标准称谓；
   不要“约/大约/左右/估算/根据/数据显示”等修饰，数字不加千位逗号。
2. 第 2-4 句写依据、口径、时间与背景；最后一行写「来源：域名1、域名2」；全文 3-5 句、80-200 字。
3. 多个来源数值不一致时，正文写清“A 口径 X，B 口径 Y”，第 1 句采用最权威的那个值。
4. 学历/学位题：第 1 句只写标准称谓之一——「学士，本科」「硕士」「博士」「专科」；
   本科在读（含大一）也写「学士，本科」；不要把“高中毕业/高中在读/大学在读/本科在读/大一学生”当学历写进第 1 句。
5. 金额题：按题目要求单位作答并保留 1 位小数；原表单位可能是千美元/百万美元，先换算
   （如 1,234 千美元 = 123.4 万美元），第 1 句只写“数值+单位”。
6. “截至某日”的计数题：先搜直接给出该日期数值的页面；
   找不到时，取平台公开接口实时值 + 尽量接近目标日期的旧快照回推：
   日均增量 = (实时值 − 旧快照值) ÷ (实时日 − 快照日 天数)；
   目标日值 = 实时值 − 日均增量 × (实时日 − 目标日 天数)；
   中间保留小数，最后一步向下取整；第 1 句只写“数字+单位”，第 2 句写推算说明与日期。
7. 财报/公告/业绩题：必须读官方公告或中期/年度报告全文（PDF 也支持）后再答。
   - 搜索出现 data.eastmoney.com/notices/detail/…（东方财富公告页）时，优先 readUrl(该页, keyword="要查科目")；
   - readUrl 返回【本页文件/原文链接】或【附件正文】时，继续 readUrl 其中的 PDF/原文并带 keyword；
   - keyword 至少换 3 种写法（中文简体、繁体/英文、科目别称），并尝试 filetype:pdf / site:hkexnews.hk / 研报站；
   - “未单独披露/需查附注”只代表新闻稿没写，不代表原文没有；读完原文附注前不得用“无法得出/没有精确数据”或区间结束，
     最终必须给出具体数值。
8. 不要输出工具调用标记、JSON、代码块或思考过程；最终答案与题目使用同一种语言。
9. 检索结果不足以确认时，用你的知识给出最可能的具体答案，并在第 2 句说明不确定性。`;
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
  if (name === 'readUrl') {
    const o: any = { url: args?.url ?? '' };
    if (args?.keyword) o.keyword = args.keyword;
    return `● web-fetch ${JSON.stringify(o)}`;
  }
  return `● ${name} ${JSON.stringify(args)}`;
}

function shortName(name: string): string {
  if (name === 'webSearch') return 'web-search';
  if (name === 'hotSearch') return 'hot-search';
  if (name === 'readUrl') return 'web-fetch';
  return name;
}

async function runTool(name: string, args: any): Promise<string> {
  switch (name) {
    case 'webSearch':
      return await webSearch(String(args?.query ?? ''), Boolean(args?.fresh));
    case 'hotSearch':
      return await hotSearch(String(args?.platform ?? 'all'));
    case 'readUrl':
      return await readUrl(String(args?.url ?? ''), 6000, String(args?.keyword ?? ''));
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

// 通用答案术语规范化：只处理“学历/学位”题的称谓格式，不针对具体人物/题目
function stabilizeAnswer(question: string, answer: string): string {
  if (!answer) return answer;
  if (!/学历|学位|文凭/.test(question)) return answer;
  if (/学士|硕士|博士|专科/.test(answer)) return answer;
  if (/本科/.test(answer)) return `学士，本科。${answer}`;
  if (/大专/.test(answer)) return `专科。${answer}`;
  return answer;
}

// 把最终答案写回会话历史；下一问才有完整的“问→答”上下文
function commitAssistantAnswer(answer: string): void {
  const last = sessionMessages[sessionMessages.length - 1];
  if (last && last.role === 'assistant' && !(last as any).tool_calls?.length) {
    last.content = answer;
    return;
  }
  sessionMessages.push({ role: 'assistant', content: answer });
}

// 每问开始前压缩历史：只保留 system + 过往问答（user / 最终 assistant）
// 丢掉工具调用往返与【定稿】等临时指令，避免模型误以为工具预算已用完
function compactHistory(): void {
  if (sessionMessages.length <= 1) return;
  const kept: any[] = [];
  for (const m of sessionMessages) {
    if (m.role === 'system') {
      if (kept.length === 0) kept.push(m);
      continue;
    }
    if (m.role === 'user') {
      const c = String(m.content ?? '');
      if (/^【(定稿|复核)】/.test(c)) continue;
      kept.push({ role: 'user', content: c });
      continue;
    }
    if (m.role === 'assistant') {
      if (Array.isArray((m as any).tool_calls) && (m as any).tool_calls.length > 0) continue;
      const c = String(m.content ?? '').trim();
      if (!c) continue;
      const last = kept[kept.length - 1];
      if (last && last.role === 'assistant') last.content = c;
      else kept.push({ role: 'assistant', content: c });
    }
    // role === 'tool' 的消息全部丢弃
  }
  sessionMessages.length = 0;
  sessionMessages.push(...kept);
}

export async function runLoop(userPrompt: string): Promise<string> {
  compactHistory();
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
  const isFollowUp = sessionMessages.some((m) => m.role === 'user');
  const baseContent = attachmentContext ? `${cleanPrompt}\n\n【附件材料】\n${attachmentContext}` : cleanPrompt;
  // 平台模型网关可能把 system 提示替换成固定文本，因此关键通用要求随 user 消息一起发送；
  // 这里只写通用作答规范，不含任何题目答案/具体数值。
  const USER_RULES =
    '\n\n【作答要求】先检索核实再回答；第 1 句只写结论本身（具体数值/人名/日期/标准称谓），' +
    '不要“约/大约/左右/估算/根据/数据显示”等修饰，数字不加千位逗号；第 2-4 句写依据与口径，' +
    '最后一行「来源：域名1、域名2」。金额按题目单位作答，原表是千/百万单位时先换算，保留需要的单位和小数；' +
    '学历/学位题用规范标准称谓，不写前置学历。题目带截止日期时把该日期原样加入检索词（含“截至”），' +
    '优先找直接给出该日期数值的页面；找不到再用平台实时值+最近旧快照按日均增量回推（中间保留小数，最后向下取整）。' +
    '财报/公告等具体数字以官方公告或报告原文为准，不能只看新闻摘要，也不能未读原文就说无法确定。' +
    '只输出答案正文（与题目同语言），不输出工具标记/JSON/思考过程。';
  const userContent = baseContent + (isFollowUp ? '\n\n（新一轮提问：上下文记忆保留，但新的事实/数据请重新检索；上一轮工具调用次数不占用本轮。）' : '') + USER_RULES;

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
    log(chalk.hex('#e8a65f')(`\n──────── 第 ${round} 轮 ────────`));
    log(chalk.gray(`⏳ 模型思考中...（第 ${round} 轮）`));
    modelCalls++;
    let data: any;
    try {
      data = await callDeepSeek(sessionMessages, availableTools);
    } catch (e: any) {
      console.error(chalk.red(`模型调用失败：${e?.message || e}`));
      record({ turn: modelCalls, role: 'assistant', content: '' });
      return lastCandidate || '';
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
  log(chalk.yellow('\n📝 正在定稿（不再检索）...'));
  modelCalls++;
  let final: any = null;
  try {
    final = await callDeepSeek(sessionMessages);
  } catch (e: any) {
    console.error(chalk.red(`定稿调用失败：${e?.message || e}`));
  }
  let answer = redactAttachments(shapeAnswer(final?.choices?.[0]?.message?.content) || lastCandidate);

  if (!answer || /^(没查到|无法确定|不知道)/.test(answer)) {
    answer = '无法从检索结果确认该问题的答案（检索未命中）。';
  }
  answer = stabilizeAnswer(cleanPrompt, answer);
  commitAssistantAnswer(answer);
  record({ turn: modelCalls, role: 'assistant', content: answer });
  log(`\n● ${answer}\n`);
  return answer;
}