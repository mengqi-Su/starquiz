/* 真题/笔记自动判定的回归：node dev/exam-kind-smoke.mjs
 *
 * 判成「真题」才会走原样整理（一道都不能少），判成「笔记」走的是「生成 N 道」那条提示词，
 * N 由题量滑块封顶。一份 60 题的卷子只要被误判成笔记，用户拿到的就是 8 道改写的题——
 * 这份判定是「整卷全提」的第一道关口，所以六条fixture钉在这里，改规则就得过这一关。
 *
 * 取函数用的是配对花括号的切片：web/app.js 是浏览器脚本，没有导出，
 * 直接 require 会把整份 DOM 依赖拖进来，切片求值是无依赖做法里最贴近真实代码的一条路。
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const src = readFileSync(path.join(ROOT, 'web', 'app.js'), 'utf8');

/** 从源码里按名字抠出一个顶层函数（含配对花括号），拼上它依赖的兄弟函数一起求值。 */
function sliceFunction(name) {
  const at = src.indexOf(`function ${name}(`);
  assert.ok(at >= 0, `web/app.js 里找不到 ${name}()`);
  const open = src.indexOf('{', at);
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') {
      depth -= 1;
      if (depth === 0) return src.slice(at, i + 1);
    }
  }
  throw new Error(`${name}() 的花括号没配上`);
}

const code = `${sliceFunction('aiEstimateQuestions')}\n${sliceFunction('aiGuessFileKind')}`;
const guessFileKind = new Function(`${code}; return aiGuessFileKind;`)();

const paper = (n, body) => Array.from({ length: n }, (_, i) => `${i + 1}. ${body}`).join('\n');

const FIXTURES = [
  ['30 题选择题卷', paper(30, '下列说法正确的是（ ）\nA. 甲\nB. 乙\nC. 丙\nD. 丁'), 'upload.pdf', 'exam'],
  // 纯简答、论述、填空的整卷没有 A/B/C/D，靠的是「（10分）」这类分值标注
  ['6 道简答题卷（无选项、有分值）', paper(6, '试述导游服务的基本原则。（10分）'), '主观题.docx', 'exam'],
  ['10 条编号复习要点（笔记）', `第一章 导游业务\n${paper(10, '要点内容一句话')}`, '第一章笔记.md', 'note'],
  ['文件名带真题、正文只有 2 题', `${paper(2, '例题内容在这里')}\nA. 甲\nB. 乙`, '语文真题.pdf', 'exam'],
  // 讲义里抄了一道带分值的真题不算整卷：分值标注不足 3 处就还是笔记
  ['讲义里只抄了一道带分值的真题', '第一章 导游实务\n1. 例题：简述地陪服务程序（10分）\n2. 要点二\n3. 要点三', '讲义.md', 'note'],
  ['空文本', '', 'x.txt', 'note'],
];

console.log('starquiz 真题判定 checks');
for (const [name, text, name2, want] of FIXTURES) {
  assert.equal(guessFileKind(text, name2), want, `${name} 判错`);
  console.log(`  ok  ${name} → ${want}`);
}
console.log('\nstarquiz 真题判定 checks passed');
