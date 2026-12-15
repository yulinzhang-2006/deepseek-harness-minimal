// src/core/agent/tools.ts
// 多引擎搜索 + 实时热榜 + 网页正文读取（全部为真实网络请求，不依赖任何搜索 API Key）
// 萌娘百科在部分网络不可达（会 ETIMEDOUT），默认关闭，需要时 HB_MOEGIRL=1 打开
// 跑分时用 HB_ENGINES 限制引擎，降低并发；不设则全开（本地调试）
const ENGINES_ENV = process.env.HB_ENGINES;
const ALLOWED_ENGINES = ENGINES_ENV
  ? new Set(ENGINES_ENV.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean))
  : null;
const engineOn = (name: string) => !ALLOWED_ENGINES || ALLOWED_ENGINES.has(name.toLowerCase());
const VARIANTS_ON = process.env.HB_VARIANTS !== '0';
const MOEGIRL = process.env.HB_MOEGIRL === '1';
const SAFE_ENGINES = new Set((process.env.HB_ENGINES || 'bing,360,360news,baike,baike360').split(','));
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

// 评测环境里外网可能被代理策略限制：HB_NO_EXTERNAL=1 时不做任何外部请求
const NO_EXTERNAL = process.env.HB_NO_EXTERNAL === '1';
export type SearchHit = {
  title: string;
  url: string;
  snippet: string;
  source: string;
};

// ---------- 基础工具 ----------

const NAMED_ENTITIES: Record<string, string> = {
  nbsp: ' ', ensp: ' ', emsp: ' ', quot: '"', amp: '&', lt: '<', gt: '>', apos: "'",
  hellip: '…', mdash: '—', ndash: '–', middot: '·', bull: '•', ldquo: '“', rdquo: '”',
  lsquo: '‘', rsquo: '’', copy: '©', reg: '®', times: '×', divide: '÷', deg: '°',
  plusmn: '±', laquo: '«', raquo: '»', trade: '™', micro: 'µ', sup2: '²', sup3: '³',
  frac12: '½', yen: '¥', euro: '€', pound: '£',
};

function codePoint(n: number): string {
  try {
    return String.fromCodePoint(n);
  } catch {
    return '';
  }
}

function decodeEntities(s: string): string {
  return s
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, h: string) => codePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_m, d: string) => codePoint(parseInt(d, 10)))
    .replace(/&([a-zA-Z][a-zA-Z0-9]+);/g, (m, n: string) => NAMED_ENTITIES[n] ?? m);
}

function clean(s: string): string {
  return decodeEntities(
    s
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<[^>]+>/g, ' '),
  )
    .replace(/[\u200b\u200c\u200d\ufeff]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

// 有些站点（360）会先 302 下发一个校验 Cookie，不回传就会无限重定向，这里做一次带 Cookie 的重试
async function fetchText(url: string, referer?: string, timeoutMs = 12000): Promise<string> {
  const headers: Record<string, string> = {
    'User-Agent': UA,
    Accept: 'text/html,application/json,*/*',
    'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
  };
  if (referer) headers.Referer = referer;
  let target = url;
  for (let hop = 0; hop < 4; hop++) {
    let res: Response;
    try {
      res = await fetch(target, {
        headers,
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e: any) {
      let host = target;
      try {
        host = new URL(target).host || target;
      } catch {
        /* 保留原串 */
      }
      console.error(`[net] ${host} → ${e?.cause?.code || e?.cause?.message || e?.message || e}`);
      throw e;
    }
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location');
      const sc = (res.headers.get('set-cookie') || '').split(';')[0];
      if (sc) headers.Cookie = sc;
      if (!loc) throw new Error(`HTTP ${res.status}（无跳转地址）`);
      target = loc.startsWith('http') ? loc : new URL(loc, target).href;
      continue;
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    const ct = res.headers.get('content-type') || '';
    let cs = /charset=["']?([\w-]+)/i.exec(ct)?.[1] || '';
    if (!cs) {
      const sniff = buf.subarray(0, 4096).toString('latin1');
      cs = /<meta[^>]+charset=["']?([\w-]+)/i.exec(sniff)?.[1] || '';
    }
    cs = cs.toLowerCase();
    if (cs === 'gb2312' || cs === 'gbk') cs = 'gb18030';
    try {
      return new TextDecoder(cs || 'utf-8').decode(buf);
    } catch {
      return new TextDecoder('utf-8').decode(buf);
    }
  }
  throw new Error('重定向次数过多');
}

// 判断是不是“要新鲜内容”的问题
function wantsFresh(q: string): boolean {
  return /最近|最新|今天|今日|昨天|刚刚|实时|热点|热梗|热搜|热度|新闻|本周|这周|近况|进展|now|today|latest|news/i.test(
    q,
  );
}

// 网络梗/流行语类问题：需要专门的查询变体和来源
const MEME_RE = /梗|热梗|什么梗|名场面|表情包|出圈|玩梗|谐音|网络用语|流行语|meme|由来|出处/;
function isMemeQuery(q: string): boolean {
  return MEME_RE.test(q);
}

// 长链接美化（头条热榜的 Url 带一长串 log_pb，截成干净的 trending 链接）
function prettyUrl(u: string): string {
  if (!u) return '';
  const tt = u.match(/toutiao\.com\/trending\/(\d+)/);
  if (tt) return `https://www.toutiao.com/trending/${tt[1]}/`;
  return u.length > 160 ? u.slice(0, 160) + '…' : u;
}

// ---------- 引擎 1：Bing 网页 ----------
async function searchBing(q: string, byDate = false): Promise<SearchHit[]> {
  const url =
    'https://cn.bing.com/search?q=' +
    encodeURIComponent(q) +
    (byDate ? '&qft=sortbydate%3d%221%22' : '');
  const html = await fetchText(url, 'https://cn.bing.com/');
  const hits: SearchHit[] = [];
  const blocks = html.split('<li class="b_algo"').slice(1, 14);
  for (const block of blocks) {
    const a = block.match(/<h2><a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/);
    if (!a) continue;
    const sn = block.match(/<p[^>]*>([\s\S]*?)<\/p>/);
    const title = clean(a[2]);
    if (!title) continue;
    hits.push({
      title,
      url: a[1],
      snippet: sn ? clean(sn[1]).slice(0, 160) : '',
      source: byDate ? 'bing·时间' : 'bing',
    });
  }
  return hits;
}

// ---------- 引擎 2：360 网页（按 h3 标题定位，跳过广告/样式块） ----------
async function search360(q: string): Promise<SearchHit[]> {
  const html = await fetchText('https://www.so.com/s?q=' + encodeURIComponent(q), 'https://www.so.com/');
  const hits: SearchHit[] = [];
  const re = /<h3[^>]*>([\s\S]*?)<\/h3>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null && hits.length < 10) {
    const title = clean(m[1]).slice(0, 120);
    if (!title || title.length < 4) continue;
    const before = html.slice(Math.max(0, m.index - 2500), m.index);
    const after = html.slice(m.index, Math.min(html.length, m.index + 1500));
    const dataUrls = before.match(/data-(?:md)?url="(https?:\/\/[^"]+)"/g) || [];
    const lastData = dataUrls.length ? dataUrls[dataUrls.length - 1] : '';
    const dm = lastData.match(/"(https?:\/\/[^"]+)"/);
    const dataUrl = dm ? dm[1] : '';
    const href =
      dataUrl ||
      (after.match(/<a[^>]+href="(https?:\/\/[^"]+)"/) || [])[1] ||
      (before.match(/<a[^>]+href="(https?:\/\/[^"]+)"/) || [])[1] ||
      '';
    if (!href) continue;
    const sn =
      after.match(/<p[^>]*class="[^"]*(?:summary|res-desc|res-comm-con|mh-desc)[^"]*"[^>]*>([\s\S]*?)<\/p>/) ||
      after.match(/<div[^>]*class="[^"]*(?:summary|res-desc)[^"]*"[^>]*>([\s\S]*?)<\/div>/) ||
      after.match(/<p[^>]*>([\s\S]*?)<\/p>/);
    hits.push({
      title,
      url: href,
      snippet: sn ? clean(sn[1]).slice(0, 160) : '',
      source: '360',
    });
  }
  return hits;
}

// ---------- 引擎 3：360 资讯（带“几分钟前”时间，适合“最近发生了什么”） ----------
async function search360News(q: string): Promise<SearchHit[]> {
  const html = await fetchText('https://news.so.com/ns?q=' + encodeURIComponent(q), 'https://news.so.com/');
  const hits: SearchHit[] = [];
  const blocks = html.split('<li class="res-list').slice(1, 12);
  for (const block of blocks) {
    const seg = block.slice(0, 4000);
    const target = seg.match(/data-url="(https?:\/\/[^"]+)"/) || seg.match(/<a[^>]+href="(https?:\/\/[^"]+)"/);
    if (!target) continue;
    const h3 = seg.match(/<h3[^>]*>([\s\S]*?)<\/h3>/);
    const title = clean(h3 ? h3[1] : '').slice(0, 120);
    if (!title) continue;
    const summary = seg.match(/<p[^>]*class="[^"]*summary[^"]*"[^>]*>([\s\S]*?)<\/p>/);
    const site = seg.match(/<cite[^>]*>([\s\S]*?)<\/cite>/);
    const time = seg.match(/class="[^"]*time[^"]*"[^>]*>([\s\S]*?)<\/span>/);
    const meta = [site ? clean(site[1]) : '', time ? clean(time[1]) : ''].filter(Boolean).join(' · ');
    hits.push({
      title,
      url: target[1],
      snippet: [meta, summary ? clean(summary[1]).slice(0, 150) : ''].filter(Boolean).join('：'),
      source: '360news',
    });
  }
  return hits;
}

// ---------- 引擎 4：百度百科词条（高精度事实：出品方/导演/主演/改编自谁的小说/首播时间） ----------
async function searchBaike(q: string): Promise<SearchHit[]> {
  const keys = strongTokensOf(q).slice(0, 3);
  if (q.length <= 14 && /[\u4e00-\u9fa5]/.test(q) && !keys.includes(q)) keys.push(q);
  if (keys.length === 0) return [];
  const hits: SearchHit[] = [];
  for (const key of keys) {
    try {
      const url =
        'https://baike.baidu.com/api/openapi/BaikeLemmaCardApi?scope=103&format=json&appid=379020&bk_key=' +
        encodeURIComponent(key);
      const j = JSON.parse(await fetchText(url, 'https://baike.baidu.com/'));
      const title = j?.title;
      const abstract = clean(String(j?.abstract || ''));
      if (!title || !abstract) continue;
      hits.push({
        title: `百度百科：${title}（${clean(String(j?.desc || ''))}）`,
        url: `https://baike.baidu.com/item/${encodeURIComponent(title)}`,
        snippet: abstract.slice(0, 320),
        source: 'baike',
      });
    } catch {
      /* 单个词条失败就跳过 */
    }
  }
  return hits;
}

// 萌娘百科并发会被限流：同词条缓存 + 全局串行
const MOEGIRL_CACHE = new Map<string, SearchHit[]>();
let moegirlChain: Promise<any> = Promise.resolve();
function moegirlSerialize<T>(task: () => Promise<T>): Promise<T> {
  const next = moegirlChain.then(task, task);
  moegirlChain = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

// ---------- 引擎 5：萌娘百科（网络迷因/梗的主要词条库） ----------
async function searchMoegirl(q: string): Promise<SearchHit[]> {
  const keys = strongTokensOf(q).slice(0, 2);
  const hits: SearchHit[] = [];

  for (const key of keys) {
    const cached = MOEGIRL_CACHE.get(key);
    if (cached) {
      hits.push(...cached);
      continue;
    }
    try {
      const found = await moegirlSerialize(async () => {
        const url =
          'https://zh.moegirl.org.cn/index.php?search=' +
          encodeURIComponent(key) +
          '&title=Special:%E6%90%9C%E7%B4%A2&fulltext=1';
        const html = await fetchText(url, 'https://zh.moegirl.org.cn/', 8000);
        const out: SearchHit[] = [];
        const re = /<div class="mw-search-result-heading"><a href="([^"]+)"[^>]*title="([^"]+)"/g;
        let m: RegExpExecArray | null;
        while ((m = re.exec(html)) !== null && out.length < 4) {
          const href = m[1].startsWith('http') ? m[1] : 'https://zh.moegirl.org.cn' + m[1];
          out.push({
            title: clean(m[2]),
            url: href,
            snippet: '萌娘百科词条（网络梗/迷因）',
            source: 'moegirl',
          });
        }
        return out;
      });
      MOEGIRL_CACHE.set(key, found);
      hits.push(...found);
    } catch (e: any) {
      console.error(`[net] moegirl ${key} → ${e?.cause?.code || e?.message || e}`);
    }
  }
  return hits;
}

// ---------- 引擎 6：360 百科（词条宽松、网络用法收录多） ----------
async function searchBaike360(q: string): Promise<SearchHit[]> {
  const keys = strongTokensOf(q).slice(0, 2);
  const hits: SearchHit[] = [];
  for (const key of keys) {
    try {
      // 这个地址通常 302 直达词条页，fetchText 会自动跟随
      const url = 'https://baike.so.com/doc/search?word=' + encodeURIComponent(key);
      const html = await fetchText(url, 'https://baike.so.com/', 8000);

      const tm = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
      if (!tm) continue;
      const title = clean(tm[1]).replace(/[_-]?360百科.*$/, '').trim();
      if (!title) continue;

      const desc = html.match(/<meta[^>]+name="description"[^>]+content="([^"]*)"/i);
      let summary = desc ? clean(desc[1]) : '';
      if (summary.length < 20) {
        const seg = html.match(/class="lemma-summary"[^>]*>([\s\S]{0,3000}?)<\/div>/i);
        if (seg) summary = clean(seg[1]);
      }
      if (summary.length < 20) continue;

      hits.push({
        title: `360百科：${title}`,
        url,
        snippet: summary.slice(0, 340),
        source: 'baike360',
      });
    } catch {
      /* 单个词条失败就跳过 */
    }
  }
  return hits;
}
// ---------- 引擎 0：DeepSeek 官方 Agent 检索 API（有官方 key 才启用） ----------
const DEEPSEEK_SEARCH_URL =
  process.env.DEEPSEEK_SEARCH_URL || 'https://api.deepseek.com/v1/tools/search';
const DEEPSEEK_SEARCH_KEY = process.env.DEEPSEEK_SEARCH_KEY || '';

async function searchDeepSeek(q: string): Promise<SearchHit[]> {
  if (!DEEPSEEK_SEARCH_KEY) return [];
  const res = await fetch(DEEPSEEK_SEARCH_URL, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${DEEPSEEK_SEARCH_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ query: q, count: 8, need_content: true }),
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = (await res.json()) as any;
  const list: any[] = Array.isArray(data?.results) ? data.results : [];
  return list
    .filter((r) => r?.url)
    .map((r) => ({
      title: clean(String(r.title || r.site_name || r.url)).slice(0, 120),
      url: String(r.url).replace(/#.*$/, ''),
      snippet: clean(String(r.summary || r.snippet || r.content || '')).slice(0, 400),
      source: 'deepseek',
    }));
}

// ---------- 聚合搜索 ----------
function dedupe(hits: SearchHit[]): SearchHit[] {
  const seen = new Set<string>();
  const out: SearchHit[] = [];
  for (const h of hits) {
    const key = h.title.replace(/\s+/g, '').slice(0, 24);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(h);
  }
  return out;
}

// 同一个站点最多保留 2 条，避免结果里全是知乎/豆瓣/盗版站
function diversify(hits: SearchHit[], perHost = 2): SearchHit[] {
  const count = new Map<string, number>();
  const out: SearchHit[] = [];
  for (const h of hits) {
    let host = h.url;
    try {
      host = new URL(h.url).host;
    } catch {
      /* 保留原样 */
    }
    const n = count.get(host) ?? 0;
    if (n >= perHost) continue;
    count.set(host, n + 1);
    out.push(h);
  }
  return out;
}

// 摘要里能看出年份；要“最新”内容时，把明显是三年前以上的旧文剔除
function looksStale(hit: SearchHit): boolean {
  const years = (hit.snippet.match(/20\d{2}/g) || []).map(Number);
  if (years.length === 0) return false;
  const newest = Math.max(...years);
  return newest <= new Date().getFullYear() - 3;
}

const STOP_WORDS = new Set([
  '推荐', '最新', '热门', '大全', '排行', '排名', '列表', '图片', '视频', '新闻',
  '什么', '怎么', '哪些', '最近', '好看', '必看', '介绍', '合集', '整理',
]);

function tokensOf(q: string): string[] {
  return q
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2);
}

// 只把“中文实义词”当成强相关条件；BL / 2026 这类英文词和“推荐/最新”这种泛词当弱条件
function strongTokensOf(q: string): string[] {
  return tokensOf(q).filter((t) => /[\u4e00-\u9fa5]/.test(t) && !STOP_WORDS.has(t));
}

// 结果相关性过滤：Bing 对“泰剧 BL 小说改编”这类中英混合长查询经常降级成单字释义页或无关广告页，
// 这里要求标题/摘要里至少命中一个中文实义词。
function relevanceFilter(hits: SearchHit[], q: string): SearchHit[] {
  const strong = strongTokensOf(q);
  if (strong.length === 0) return hits;
  return hits.filter((h) => {
    const hay = h.title + ' ' + h.snippet;
    return strong.some((t) => hay.includes(t));
  });
}

// 查询变体：中英混合时补一个“英文词在前”的版本；关键词超过 2 个时再补一个“只留核心词”的短查询
function queryVariants(q: string): string[] {
  const parts = q.split(/\s+/).filter(Boolean);
  const isAscii = (t: string) => /^[\x20-\x7E]+$/.test(t);
  const ascii = parts.filter(isAscii);
  const cjk = parts.filter((t) => !isAscii(t));
  const out: string[] = [];
  if (ascii.length > 0 && cjk.length > 0) {
    const reordered = [...ascii, ...cjk].join(' ');
    if (reordered !== q) out.push(reordered);
  }
  const strong = cjk.filter((t) => !STOP_WORDS.has(t));
  if (parts.length > 2 && strong.length > 0) {
    const short = [strong[0], ...ascii].join(' ').trim();
    if (short && short !== q && !out.includes(short)) out.push(short);
  }
  // 词义类问题（“X 是什么/什么意思/由来”）：补“是什么/出处”两个角度，
  // 不预设它是梗，也不只按字面义搜
  const lookupTokens = strongTokensOf(q);
  if (lookupTokens.length > 0 && tokensOf(q).length <= 3) {
    const base = lookupTokens[0];
    for (const suffix of ['是什么意思', '出处']) {
      const v = `${base} ${suffix}`.trim();
      if (v !== q && !out.includes(v)) out.push(v);
    }
  }

  // 只有题目明确在问“梗”，才追加梗专用查询
  if (isMemeQuery(q) && lookupTokens.length > 0) {
    const v = `${lookupTokens[0]} 什么梗`;
    if (!out.includes(v)) out.push(v);
  }

  return [q, ...out].slice(0, 4);
}

// 模型偶尔会把整句问题当关键词（里面一个空格都没有），这里做一次轻量“去口语”
function normalizeQuery(input: string): string {
  let q = input.trim();
  if (/\s/.test(q)) return q;
  q = q
    .replace(/[？?！!。，,、：:；;]/g, '')
    .replace(/最近|最新|很火的|很火|热门|有哪些|哪些|是什么|怎么样|推荐|盘点|一下|请问|帮我|的|了|吗|呢|啊|呀|吧/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  // 中英之间补个空格，方便后续按词处理（例如 “BL泰剧” → “BL 泰剧”）
  q = q.replace(/([\u4e00-\u9fa5])([A-Za-z0-9])/g, '$1 $2').replace(/([A-Za-z0-9])([\u4e00-\u9fa5])/g, '$1 $2');
  // 英文词放前面：实测 Bing 对 “BL 泰剧 小说改编” 这种词序更友好
  const parts = q.split(/\s+/).filter(Boolean);
  const ascii = parts.filter((t) => /^[\x20-\x7E]+$/.test(t));
  const cjk = parts.filter((t) => !/^[\x20-\x7E]+$/.test(t));
  if (ascii.length > 0 && cjk.length > 0 && ascii[0] !== parts[0]) {
    q = [...ascii, ...cjk].join(' ');
  }
  return q.length >= 2 ? q : input.trim();
}

// 同一个关键词在一次会话里只真搜一次（模型有时会反复搜同一句话，白烧好几轮）
const SEARCH_CACHE = new Map<string, { at: number; text: string }>();
const CACHE_TTL = 10 * 60 * 1000;

export async function webSearch(query: string, fresh = false): Promise<string> {
  if (NO_EXTERNAL) {
    return '（当前环境未开放外部检索，请直接基于已有知识与附件作答，并在置信度写“低（未联网核实）”。）';
  }
  const q = normalizeQuery(query || '');
  if (!q) return '搜索失败：关键词为空。';
  const freshFlag = fresh === true || wantsFresh(q);

  const cacheKey = `${q}|${freshFlag}`;
  const cached = SEARCH_CACHE.get(cacheKey);
  if (cached && Date.now() - cached.at < CACHE_TTL) {
    return `（同一关键词已搜过，直接复用结果）\n\n${cached.text}`;
  }
  const variants = queryVariants(q);
  const engines: Array<[string, Promise<SearchHit[]>]> = [];
  if (DEEPSEEK_SEARCH_KEY && engineOn('deepseek')) engines.push(['deepseek', searchDeepSeek(q)]);
  if (engineOn('bing')) engines.push(['bing', searchBing(q, false)]);
  if (engineOn('360')) engines.push(['360', search360(q)]);
  if (engineOn('360news')) engines.push(['360news', search360News(q)]);
  if (engineOn('baike')) engines.push(['baike', searchBaike(q)]);
  if (engineOn('baike360')) engines.push(['baike360', searchBaike360(q)]);
  if (VARIANTS_ON) {
    variants.slice(1).forEach((v: string) => engines.push([`bing·${v}`, searchBing(v, false)]));
  }
  if (freshFlag && engineOn('bing')) engines.push(['bing时间', searchBing(q, true)]);
  if (MOEGIRL && isMemeQuery(q) && engineOn('moegirl')) engines.push(['moegirl', searchMoegirl(q)]);

  const settled = await Promise.allSettled(engines.map((e) => e[1]));
  const hits: SearchHit[] = [];
  const status: string[] = [];
  settled.forEach((s, i) => {
    const name = engines[i][0];
    if (s.status === 'fulfilled') {
      hits.push(...s.value);
      status.push(`${name}(${s.value.length})`);
    } else {
      const msg = String((s as any).reason?.message || (s as any).reason || '').slice(0, 80);
      status.push(`${name}(失败${msg ? ':' + msg : ''})`);
    }
  });
  if (process.env.HB_DEBUG_SEARCH === '1') {
    console.error(`[search] ${q} | ${status.join(' ')}`);
  }
  let pool = dedupe(hits);
  const strict = relevanceFilter(pool, q);
  let chosen = strict;
  if (chosen.length < 3) {
    // 强相关太少 → 放宽到“任意关键词命中”，仍比整页无关结果强
    const loose = pool.filter((h) => tokensOf(q).some((t) => (h.title + ' ' + h.snippet).includes(t)));
    if (loose.length > chosen.length) chosen = loose;
  }
  if (chosen.length === 0) chosen = pool;
  if (freshFlag) {
    const freshOnly = chosen.filter((h) => !looksStale(h));
    if (freshOnly.length >= 4) chosen = freshOnly;
  }
  const merged = rankHits(diversify(chosen), q).slice(0, 10);
  if (merged.length === 0) {
    return `没有搜到结果（引擎状态：${status.join(' ')}）。换更短的关键词试试，或改用 hotSearch 看热榜。`;
  }

  // 摘要都太短（多半是列表页/需要点进去的站），就顺手把排名第一的页面正文抓一段回来，
  // 省掉模型额外的一轮 readUrl，也避免它因为“看不到内容”而乱猜。
  let deepRead = '';
  const top = merged[0];
  const thin = (top?.snippet || '').length < 150 || merged.every((h) => (h.snippet || '').length < 60);
  if (thin) {
    try {
      const page = await readUrl(merged[0].url, 1800);
      if (page && !page.startsWith('读取失败')) deepRead = `\n\n【首条结果正文节选】\n${page}`;
    } catch {
      /* 抓不到就算了 */
    }
  }

  const body = merged
    .map((h, i) => `${i + 1}. [${h.source}] ${h.title}\n   ${prettyUrl(h.url)}\n   ${h.snippet || '（无摘要）'}`)
    .join('\n\n');
  const text = `搜索词：${q}${freshFlag ? '（含按时间排序的结果）' : ''}｜引擎：${status.join(' ')}\n\n${body}${deepRead}`;
  SEARCH_CACHE.set(cacheKey, { at: Date.now(), text });
  return text;
}

// 来源质量打分：官方/百科/主流媒体优先，盗版影视站和聚合站降权
function sourceScore(hit: SearchHit, query: string): number {
  let host = '';
  try {
    host = new URL(hit.url).host;
  } catch {
    host = hit.url;
  }
  let score = 0;
  if (hit.source === 'baike') {
    const title = hit.title;
    const keys = strongTokensOf(query);
    const matched = keys.length === 0 || keys.some((k) => title.includes(k) || k.includes(title));
    // 梗类问题：只有“梗/迷因/流行语”类词条才算强证据，普通词条的字典义要压下去
    const memeEntry = /梗|迷因|流行语|网络用语|名场面|meme/i.test(title);
    if (isMemeQuery(query)) {
      score += memeEntry ? 5 : matched ? 1 : -1;
    } else {
      score += matched ? 5 : -1;
    }
  }
  if (hit.source === 'moegirl') {
    const t = hit.title;
    const keys = strongTokensOf(query);
    const matched = keys.some((k) => t.includes(k) || k.includes(t));
    score += matched ? 6 : 2; // 梗的主力来源，命中词条就置顶
  }
  if (hit.source === 'baike360') score += 4;
  if (/(^|\.)(gov\.cn|edu\.cn)$/.test(host) || /(baike\.baidu\.com|wikipedia\.org|zhihu\.com|douban\.com|xinhuanet\.com|people\.com\.cn|cctv\.com|thepaper\.cn|caixin\.com|jiemian\.com|36kr\.com|sina\.com\.cn|theinitium\.com)/.test(host)) {
    score += 3;
  }
  if (/(blglhub\.com|mydramalist\.com)/.test(host)) score += 2;
  if (/(jumeibang|hanju-vod|yundouweb|zhimashike|johntwayne|moviewiser|blxiaoshuo|nushort|blinktoon)/.test(host)) {
    score -= 3;
  }
  if (/^https?:\/\/www\.so\.com\/link/.test(hit.url)) score -= 2;
  if (hit.source === '360news' || hit.source === 'bing·时间') score += 1;
  if (hit.source === 'deepseek') score += 8;
  return score;
}

function rankHits(hits: SearchHit[], query: string): SearchHit[] {
  return hits
    .map((h, i) => ({ h, i, s: sourceScore(h, query) }))
    .sort((a, b) => b.s - a.s || a.i - b.i)
    .map((x) => x.h);
}

// ---------- 实时热榜 ----------

type HotItem = { rank: number; word: string; extra: string; url?: string };

async function hotWeibo(): Promise<HotItem[]> {
  const text = await fetchText('https://weibo.com/ajax/side/hotSearch', 'https://weibo.com/');
  const j = JSON.parse(text);
  const list = (j?.data?.realtime ?? []) as any[];
  return list
    .filter((x) => x && x.word && !x.is_ad)
    .slice(0, 10)
    .map((x, i) => ({
      rank: i + 1,
      word: x.word,
      extra: x.num ? `热度 ${x.num}` : x.label_name || '',
      url: `https://s.weibo.com/weibo?q=${encodeURIComponent(x.word_scheme || x.word)}`,
    }));
}

async function hotDouyin(): Promise<HotItem[]> {
  const text = await fetchText(
    'https://www.iesdouyin.com/web/api/v2/hotsearch/billboard/word/',
    'https://www.douyin.com/',
  );
  const j = JSON.parse(text);
  const list = (j?.word_list ?? []) as any[];
  return list.slice(0, 10).map((x, i) => ({
    rank: i + 1,
    word: x.word,
    extra: x.hot_value ? `热度 ${x.hot_value}` : '',
  }));
}

async function hotToutiao(): Promise<HotItem[]> {
  const text = await fetchText(
    'https://www.toutiao.com/hot-event/hot-board/?origin=toutiao_pc',
    'https://www.toutiao.com/',
  );
  const j = JSON.parse(text);
  const list = (j?.data ?? []) as any[];
  return list.slice(0, 10).map((x, i) => ({
    rank: i + 1,
    word: x.Title,
    extra: x.HotValue ? `热度 ${x.HotValue}` : '',
    url: prettyUrl(x.Url || ''),
  }));
}

async function hotBilibili(): Promise<HotItem[]> {
  const text = await fetchText(
    'https://api.bilibili.com/x/web-interface/ranking/v2?rid=0&type=all',
    'https://www.bilibili.com/',
  );
  const j = JSON.parse(text);
  const list = (j?.data?.list ?? []) as any[];
  return list.slice(0, 10).map((x, i) => ({
    rank: i + 1,
    word: x.title,
    extra: ['B站热门', x.owner?.name].filter(Boolean).join(' · '),
    url: x.short_link_v2 || (x.bvid ? `https://www.bilibili.com/video/${x.bvid}` : undefined),
  }));
}

async function hotBaidu(): Promise<HotItem[]> {
  const html = await fetchText('https://top.baidu.com/board?tab=realtime', 'https://top.baidu.com/');
  const m = html.match(/<!--s-data:([\s\S]*?)-->/);
  if (!m) throw new Error('百度热榜结构变化');
  const data = JSON.parse(m[1]);
  const list = (data?.data?.cards?.[0]?.content ?? []) as any[];
  return list
    .filter((x) => x && x.word)
    .slice(0, 10)
    .map((x, i) => ({
      rank: i + 1,
      word: x.word,
      extra: `百度热搜${x.hotScore ? ' · 热度 ' + x.hotScore : ''}${x.isTop ? ' · 置顶' : ''}`,
      url: `https://www.baidu.com/s?wd=${encodeURIComponent(x.word)}`,
    }));
}

const HOT_SOURCES: Record<string, [string, () => Promise<HotItem[]>]> = {
  weibo: ['微博热搜', hotWeibo],
  douyin: ['抖音热榜', hotDouyin],
  toutiao: ['头条热榜', hotToutiao],
  bilibili: ['B站热门', hotBilibili],
  baidu: ['百度热搜', hotBaidu],
};

function formatHot(name: string, items: HotItem[]): string {
  const head = `【${name}】共 ${items.length} 条`;
  const body = items
    .map(
      (x) =>
        `${String(x.rank).padStart(2, '0')}. ${x.word}${x.extra ? `（${x.extra}）` : ''}${
          x.url ? `\n    ${prettyUrl(x.url)}` : ''
        }`,
    )
    .join('\n');
  return `${head}\n${body}`;
}

export async function hotSearch(platform = 'all'): Promise<string> {
  if (NO_EXTERNAL) return '（当前环境未开放外部检索。）';
  const want = String(platform || 'all').toLowerCase();
  const chosen = want === 'all' || !HOT_SOURCES[want] ? ['weibo', 'douyin', 'toutiao', 'baidu'] : [want];
  const results = await Promise.allSettled(chosen.map((k) => HOT_SOURCES[k][1]()));
  const parts: string[] = [];
  const bad: string[] = [];
  results.forEach((r, i) => {
    const key = chosen[i];
    if (r.status === 'fulfilled' && r.value.length > 0) {
      parts.push(formatHot(HOT_SOURCES[key][0], r.value));
    } else {
      bad.push(`${HOT_SOURCES[key][0]}(失败)`);
    }
  });
  if (parts.length === 0) {
    return `实时热榜全部拉取失败：${bad.join(' ')}。可以改用 webSearch 搜索具体话题。`;
  }
  const footer = bad.length ? `\n\n（未取到：${bad.join(' ')}）` : '';
  return parts.join('\n\n') + footer;
}

// ---------- 读取网页正文 ----------
// 很多站点（如 mydramalist / blglhub）真正的正文在 <main>、id="content"、<article> 里，
// 直接截全文前 4000 字只会读到导航栏。这里先定位正文容器，再抽文字。
const CONTENT_MARKERS = ['<main', 'id="content"', 'class="content', '<article', 'id="main"', 'class="post'];

function pickRegion(html: string): string {
  for (const marker of CONTENT_MARKERS) {
    const i = html.indexOf(marker);
    if (i >= 0) return html.slice(i, i + 15000);
  }
  return html;
}

function stripChrome(s: string): string {
  return s
    .replace(/<nav[\s\S]*?<\/nav>/gi, ' ')
    .replace(/<header[\s\S]*?<\/header>/gi, ' ')
    .replace(/<footer[\s\S]*?<\/footer>/gi, ' ')
    .replace(/<aside[\s\S]*?<\/aside>/gi, ' ')
    .replace(/<form[\s\S]*?<\/form>/gi, ' ');
}

export async function readUrl(url: string, maxChars = 6000): Promise<string> {
  if (NO_EXTERNAL) return '（当前环境未开放外部检索。）';
  const u = (url || '').trim();
  if (!/^https?:\/\//i.test(u)) return `读取失败：URL 不合法（${u}）。`;
  try {
    const html = await fetchText(u, undefined, 15000);
    const titleM = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    const title = titleM ? clean(titleM[1]) : u;
    const text = clean(stripChrome(pickRegion(html)));
    if (!text || text.length < 40) {
      return `读取失败：${u} 没有可提取的正文（可能需要 JS 渲染，换一个来源页面试试）。`;
    }
    const body = text.slice(0, maxChars);
    return `【页面】${title}\n【链接】${u}\n【正文（节选 ${body.length} 字）】\n${body}${
      text.length > maxChars ? '\n……（已截断）' : ''
    }`;
  } catch (e: any) {
    const why = e?.cause?.code || e?.cause?.message || e?.message || String(e);
    return `读取失败（${why}）：${u}`;
  }
}
// ---------- 给大模型的工具清单 ----------
export const availableTools = [
  {
    type: 'function',
    function: {
      name: 'webSearch',
      description:
        '联网搜索（Bing + 360 + 360资讯 + 百度百科 + 360百科 多引擎聚合，返回标题、链接、摘要）。query 只放关键词（例如“美联储 加息 影响”），不要放整句问题，也不要把“最近/帮我/查一下”写进去。复杂问题请拆成 2-4 个不同角度的关键词，一次返回多个 tool_calls 并发调用。',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '搜索关键词（纯关键词，可带引号或 site: 语法）' },
          fresh: { type: 'boolean', description: '是否只要最近发生的内容（true 会追加按时间排序的结果）' },
        },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'hotSearch',
      description:
        '拉取实时热榜（微博热搜 / 抖音热榜 / 头条热榜 / B站热门 / 百度热搜）。用户问“最近的热梗、热搜、爆点、大家在看什么、实时热点”时先调它，再针对榜上关键词用 webSearch 查详情。',
      parameters: {
        type: 'object',
        properties: {
          platform: {
            type: 'string',
            enum: ['all', 'weibo', 'douyin', 'toutiao', 'bilibili', 'baidu'],
            description: '要拉取的平台，all 表示微博+抖音+头条+百度',
          },
        },
        required: [],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'readUrl',
      description: '读取指定网页的正文文本（自动去标签）。搜索结果摘要不够、需要看原文细节时使用。',
      parameters: {
        type: 'object',
        properties: {
          url: { type: 'string', description: '要读取的完整网页链接（http/https）' },
        },
        required: ['url'],
      },
    },
  },
];