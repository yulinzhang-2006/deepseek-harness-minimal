// src/core/session/trace.ts
// harness-bench 轨迹：UTF-8 JSONL，每行一个对象。
// 严格约束：seq 从 0 连续；turn 从 1（首轮前的系统提示用 0）；time 为 Unix 毫秒；
// 不允许多余字段、不允许 null 协议字段；tool 记录写 name / arguments(对象) / result，可带 end_time。
import { writeFileSync } from 'node:fs';
import path from 'node:path';

export type TraceEntry = {
  turn: number;
  role: 'system' | 'user' | 'context' | 'assistant' | 'tool';
  content?: string;
  source?: string;
  name?: string;
  arguments?: any;
  result?: string;
  end_time?: number;
};

const records: any[] = [];
let seq = 0;

export function resetTrace(): void {
  records.length = 0;
  seq = 0;
}

export function record(entry: TraceEntry): void {
  const line: any = { seq: seq++, turn: entry.turn, time: Date.now(), role: entry.role };

  if (entry.role === 'tool') {
    line.name = entry.name ?? '';
    line.arguments = entry.arguments ?? {};
    line.result = String(entry.result ?? '').slice(0, 4000);
  } else if (entry.role === 'context') {
    line.content = String(entry.content ?? '');
    line.source = String(entry.source ?? '附件');
  } else {
    line.content = String(entry.content ?? '');
  }

  records.push(line);
}

export function traceCount(): number {
  return records.length;
}

// 写文件并返回绝对路径（评测器要求 trace 是绝对路径）
export function writeTrace(file = 'hb_trace.jsonl'): string {
  const abs = path.resolve(file);
  const body = records.map((r) => JSON.stringify(r)).join('\n') + '\n';
  writeFileSync(abs, body, 'utf8');
  return abs;
}