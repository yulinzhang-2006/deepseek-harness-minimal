// src/core/ui/hamster.ts
// 秋日像素仓鼠：4 帧动画（睁眼/闭眼 × 张嘴/咀嚼），横幅与等待动画共用
import chalk from 'chalk';

// 模板：E=眼睛占位，M=嘴巴占位
const TEMPLATE = [
  '        ▄▄▄▄▄▄          ▄▄▄▄▄▄        ',
  '      ▄████████▄      ▄████████▄      ',
  '     ██████████████████████████████   ',
  '    ████████████████████████████████  ',
  '    ████████████████████████████████  ',
  '    ████  E                E  ████    ',
  '    ████         ▄▄▄         ████     ',
  '    ████▄       M       ▄████     ',
  '     ████████████████████████████     ',
  '      ▀████████████████████████▀      ',
  '        ▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀        ',
];

const fur = (s: string) => chalk.hex('#c98a4b')(s);
const eyeOpen = (s: string) => chalk.hex('#3b2a1e')(s);
const eyeClosed = (s: string) => chalk.hex('#7a5636')(s);
const nose = (s: string) => chalk.hex('#d97b5a')(s);

type Frame = { closed: boolean; chew: boolean };
const FRAMES: Frame[] = [
  { closed: false, chew: false }, // 睁眼、闭嘴
  { closed: false, chew: true }, // 睁眼、咀嚼
  { closed: true, chew: false }, // 眨眼、闭嘴
  { closed: true, chew: true }, // 眨眼、咀嚼
];

export const HAMSTER_FRAME_COUNT = FRAMES.length;
export const HAMSTER_HEIGHT = TEMPLATE.length;

function colorizeRow(raw: string, row: number, f: Frame): string {
  if (row === 5) {
    // 眼睛行
    const eye = f.closed ? eyeClosed('▄') : eyeOpen('●');
    const parts = raw.split('E');
    return parts.map((p, i) => fur(p) + (i < parts.length - 1 ? eye : '')).join('');
  }
  if (row === 6) {
    // 鼻子
    const idx = raw.indexOf('▄▄▄');
    if (idx >= 0) return fur(raw.slice(0, idx)) + nose('▄▄▄') + fur(raw.slice(idx + 3));
  }
  if (row === 7) {
    // 嘴巴：咀嚼时换成 ▄▄▄
    const idx = raw.indexOf('M');
    if (idx >= 0) {
      const mouth = f.chew ? nose('▄▄▄  ') : nose('▀▀▀▀▀');
      return fur(raw.slice(0, idx)) + mouth + fur(raw.slice(idx + 1));
    }
  }
  return fur(raw);
}

export function hamsterLines(frameIndex = 0): string[] {
  const f = FRAMES[((frameIndex % FRAMES.length) + FRAMES.length) % FRAMES.length];
  return TEMPLATE.map((raw, i) => colorizeRow(raw, i, f));
}