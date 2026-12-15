// src/core/llm/deepseek.ts
// 模型通信：使用 --baseurl / --key（headless 注入环境变量）。
// - 模型请求经平台代理（undici ProxyAgent + 临时 CA）；网页抓取在 tools/attachments 用普通 fetch 直连
// - baseurl 自适应（已含 /v1 就只补 /chat/completions）
// - 模型名被拒自动换候选；思考型模型 content 为空时从 reasoning_content 取结论
import chalk from 'chalk';
import fs from 'node:fs';
import { Agent, ProxyAgent, fetch as undiciFetch } from 'undici';

const MODEL_CANDIDATES = [
  process.env.DSH_MODEL,
  process.env.DEEPSEEK_MODEL,
  'deepseek-flash',
  'deepseek-chat',
  'default',
].filter(Boolean) as string[];

let modelIndex = 0;
let loggedEndpoint = false;

// 只有模型调用走代理；工具里的全局 fetch 是直连（wrapper 里不要设 NODE_USE_ENV_PROXY）
let _dispatcher: any;
function getDispatcher() {
  if (_dispatcher !== undefined) return _dispatcher;
  const raw = process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy;
  const uri = raw && !/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? `http://${raw}` : raw;
  const caPaths = [process.env.NODE_EXTRA_CA_CERTS, process.env.SSL_CERT_FILE].filter(
    (p): p is string => Boolean(p) && fs.existsSync(p as string),
  );
  const ca = caPaths.length ? Buffer.concat(caPaths.map((p) => fs.readFileSync(p))) : undefined;
  _dispatcher = uri
    ? new ProxyAgent({ uri, requestTls: { ca, rejectUnauthorized: Boolean(ca) }, proxyTls: { ca } })
    : ca
      ? new Agent({ connect: { ca } })
      : null;
  return _dispatcher;
}

function endpoint(): string {
  const raw = (process.env.DEEPSEEK_BASE_URL || 'https://api.deepseek.com').trim().replace(/\/+$/, '');
  if (/\/chat\/completions$/i.test(raw)) return raw;
  if (/\/v\d+$/i.test(raw)) return `${raw}/chat/completions`;
  return `${raw}/v1/chat/completions`;
}

function isModelError(status: number, text: string): boolean {
  if (status !== 400 && status !== 404 && status !== 422) return false;
  const mentionsModel = /model/i.test(text);
  const looksLikeMissing =
    /(not found|not exist|does not exist|not supported|unsupported|invalid|unknown|required|no available|no such)/i.test(
      text,
    );
  return mentionsModel && looksLikeMissing;
}

function authHint(status: number, text: string): string {
  const masked = text.replace(/sk-[A-Za-z0-9_\-]+/g, 'sk-***');
  if (status === 401 || status === 403) {
    return `鉴权失败（HTTP ${status}）：--key 无效或已过期。\n服务端返回：${masked.slice(0, 200)}`;
  }
  if (status === 402) return `余额不足（HTTP 402）：${masked.slice(0, 200)}`;
  return `HTTP ${status}：${masked.slice(0, 300)}`;
}

export async function callDeepSeek(messages: any[], tools?: any[], retries = 3) {
  const apiKey = process.env.DEEPSEEK_API_KEY || '';
  if (!apiKey) {
    throw new Error('缺少 DEEPSEEK_API_KEY（.env 或 --key 都没给）。');
  }
  if (!/^[\x20-\x7E]+$/.test(apiKey)) {
    throw new Error('API key 含非 ASCII 字符（多半是占位符）；HTTP 头无法发送，请换成真实 key。');
  }

  const body: any = {
    messages,
    temperature: Number(process.env.HB_TEMPERATURE ?? 0),
  };
  if (tools && tools.length > 0) body.tools = tools;

  let lastError = '';

  for (let attempt = 0; attempt < retries; attempt++) {
    for (let mi = modelIndex; mi < MODEL_CANDIDATES.length; mi++) {
      body.model = MODEL_CANDIDATES[mi];

      try {
        if (!loggedEndpoint) {
          console.error(`[llm] POST ${endpoint()} · model=${body.model}`);
          loggedEndpoint = true;
        }

        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 45000);
        const response = await undiciFetch(endpoint(), {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${apiKey}`,
          },
          body: JSON.stringify(body),
          signal: controller.signal,
          dispatcher: getDispatcher() ?? undefined,
        } as any);
        clearTimeout(timeoutId);

        const text = await response.text();

        if (!response.ok) {
          if (isModelError(response.status, text)) {
            lastError = `model=${body.model} 不被接受`;
            continue; // 换下一个候选模型
          }
          throw new Error(authHint(response.status, text));
        }

        modelIndex = mi; // 记住能用的模型，后续轮次不再试错
        try {
          const data = JSON.parse(text);
          // 思考型模型 content 可能为空，结论只在 reasoning_content 里 → 取末尾几行兜底
          const msg = data?.choices?.[0]?.message;
          if (
            msg &&
            !String(msg.content ?? '').trim() &&
            typeof msg.reasoning_content === 'string' &&
            msg.reasoning_content.trim()
          ) {
            const tail = msg.reasoning_content
              .split('\n')
              .map((l: string) => l.trim())
              .filter((l: string) => l && !/^[#*\-`>]+$/.test(l))
              .slice(-4)
              .join(' ');
            msg.content = tail.slice(0, 800);
          }
          return data;
        } catch {
          throw new Error(`返回不是 JSON：${text.slice(0, 200)}`);
        }
      } catch (error: any) {
        lastError = error?.message || String(error);
        if (/鉴权失败|余额不足/.test(lastError)) throw new Error(lastError);
        if (attempt === retries - 1) break;
        console.error(chalk.yellow(`\n⚠️ 请求失败，2 秒后重试（${attempt + 1}/${retries}）：${lastError.slice(0, 120)}`));
        await new Promise((r) => setTimeout(r, 2000));
      }
    }
  }

  throw new Error(
    `模型请求失败：${lastError}\n已尝试的模型名：${MODEL_CANDIDATES.join(' / ')}。` +
      `如果平台要求固定模型名，用 DSH_MODEL=<名字> 指定。`,
  );
}