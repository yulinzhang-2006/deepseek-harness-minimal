// src/core/session/attachments.ts
// 处理 prompt 里的附件：
//   ![附件 1](https://…png)      → 图片
//   [附件 2](https://…csv)       → 普通文件
// 能读文本的（txt/csv/md/json/html…）直接抽出来给模型；图片/二进制文件只登记、不假装读到了。
// 轨迹里必须去掉带签名的链接，只保留“附件 N”。
import { execFileSync } from 'node:child_process';
import { readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
export type Attachment = {
  n: number;
  url: string;
  isImage: boolean;
  ext: string;
};

const IMAGE_EXT = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'svg']);
const TEXT_EXT = new Set(['txt', 'csv', 'tsv', 'md', 'json', 'jsonl', 'html', 'htm', 'xml', 'log', 'yaml', 'yml', 'ini']);

export function parseAttachments(prompt: string): Attachment[] {
  const out: Attachment[] = [];
  const seen = new Set<string>();

  // 同时匹配 Markdown 图片 ![附件 1](url) 和普通链接 [附件 2](url)
  const re = /!?\[(?:附件|Attachment)\s*(\d+)\]\((https?:\/\/[^\s)]+)\)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(prompt)) !== null) {
    const n = Number(m[1]);
    const url = m[2];
    if (!url || seen.has(url)) continue;
    seen.add(url);
    const clean = url.split('?')[0].split('#')[0];
    const lastSeg = clean.split('/').pop() || '';
    const dot = lastSeg.lastIndexOf('.');
    let ext = dot >= 0 ? lastSeg.slice(dot + 1).toLowerCase() : '';
    if (!/^[a-z0-9]{1,5}$/.test(ext)) ext = ''; // 没有扩展名（例如文章 URL）当正文页处理
    out.push({ n, url, isImage: IMAGE_EXT.has(ext), ext });
  }
  return out;
}

// 轨迹/日志用：把带签名的链接删掉，只留“附件 N”
export function redactAttachments(text: string): string {
  return text
    .replace(/!?\[((?:附件|Attachment)\s*\d+)\]\(https?:\/\/[^\s)]+\)/g, '[$1]')
    .replace(/https?:\/\/[^\s)]+[?&](?:signature|token|state|key|expires)=[^\s)]*/gi, '[已省略签名链接]');
}

function isTextLike(a: Attachment): boolean {
  return !a.isImage && (TEXT_EXT.has(a.ext) || a.ext === '');
}

async function download(url: string, timeoutMs = 15000): Promise<{ buf: Buffer; type: string }> {
  let res: Response;
  try {
    res = await fetch(url, {
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
        Accept: '*/*',
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e: any) {
    console.error(`[net] 附件 ${new URL(url).host} → ${e?.cause?.code || e?.cause?.message || e?.message || e}`);
    throw e;
  }
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const type = res.headers.get('content-type') || '';
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > 4 * 1024 * 1024) throw new Error('文件过大（>4MB）');
  return { buf, type };
}

function stripHtml(s: string): string {
  return s
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim();
}

// 用 tesseract 把图片转成文字；没装就返回空字符串（不报错）
function ocrImage(buf: Buffer, ext: string): string {
  const tmpIn = path.join(os.tmpdir(), `hb_${Date.now()}.${ext || 'png'}`);
  const tmpOut = tmpIn.replace(/\.\w+$/, '_ocr');
  try {
    writeFileSync(tmpIn, buf);
    try {
      execFileSync('tesseract', [tmpIn, tmpOut, '-l', 'chi_sim+eng', '--psm', '6'], {
        stdio: 'ignore',
        timeout: 60000,
      });
    } catch {
      return '';
    }
    const out = readFileSync(tmpOut + '.txt', 'utf8');
    return out.replace(/\s+/g, ' ').trim();
  } catch {
    return '';
  } finally {
    try {
      unlinkSync(tmpIn);
      unlinkSync(tmpOut + '.txt');
    } catch {
      /* 忽略清理失败 */
    }
  }
}

export type AttachmentBrief = { n: number; kind: string };

// 把附件读成可直接塞进上下文的文本
export async function readAttachments(
  list: Attachment[],
): Promise<{ context: string; briefs: AttachmentBrief[] }> {
  if (list.length === 0) return { context: '', briefs: [] };

  const parts: string[] = [];
  const briefs: AttachmentBrief[] = [];
  let total = 0;

  for (const a of list) {
    if (a.isImage) {
      try {
        const { buf } = await download(a.url);
        const ocr = ocrImage(buf, a.ext);
        if (ocr.length >= 20) {
          briefs.push({ n: a.n, kind: '图片（OCR）' });
          parts.push(`[附件 ${a.n}] 图片 OCR 结果（${ocr.length} 字）\n${ocr.slice(0, 2500)}`);
        } else {
          briefs.push({ n: a.n, kind: '图片（OCR 失败）' });
          parts.push(`[附件 ${a.n}] 图片：没装 tesseract 或识别为空，无法读出内容`);
        }
      } catch (e: any) {
        briefs.push({ n: a.n, kind: '图片（下载失败）' });
        parts.push(`[附件 ${a.n}] 图片下载失败（${e?.message || e}）`);
      }
      continue;
    }

    try {
      const { buf, type } = await download(a.url);
      let text = buf.toString('utf8');
      if (/html/i.test(type) || a.ext === 'html' || a.ext === 'htm') text = stripHtml(text);
      const sliced = text.slice(0, Math.max(0, Math.min(2500, 9000 - total)));
      total += sliced.length;
      briefs.push({ n: a.n, kind: `${a.ext || 'text'} 文本` });
      parts.push(`[附件 ${a.n}] ${a.ext || 'text'}（${buf.length} 字节，节选 ${sliced.length} 字）\n${sliced}`);
    } catch (e: any) {
      briefs.push({ n: a.n, kind: '读取失败' });
      parts.push(`[附件 ${a.n}] 读取失败（${e?.message || e}）`);
    }
    if (total >= 8000) break;
  }

  return { context: parts.join('\n\n'), briefs };
}