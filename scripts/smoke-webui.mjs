// 控制台前端的注入面回归测试。
//
//   node scripts/smoke-webui.mjs
//
// 脚本检查真正的 wwwroot/app.js：
//   1. 不再使用 innerHTML / outerHTML / insertAdjacentHTML / document.write 等 HTML 写入接口；
//   2. 代码里没有内联 on* 事件属性；
//   3. 每个 data-action 都有处理函数，且没有定义了却没人用的动作；
//   4. app.js 能在最小 DOM 桩件下完成顶层加载与 boot，不抛错。
//
// 背景：教室名与老师显示名都能由匿名接口写入。旧实现把它们拼进内联事件属性，
// 后来改为属性转义 + 事件委托；现在一律通过 textContent 与 setAttribute 写进
// DOM，不再经过 HTML 解析器。这个脚本守住"不回到拼接 HTML"这条底线。
//
// 退出码 0 表示通过。

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import vm from 'node:vm';

const here = dirname(fileURLToPath(import.meta.url));
const appJsPath = join(here, '..', 'src', 'ClassShout.RelayServer', 'wwwroot', 'app.js');
const source = readFileSync(appJsPath, 'utf8');

let failures = 0;

function check(name, ok, detail) {
  if (ok) {
    console.log(`  [通过] ${name}${detail ? ' —— ' + detail : ''}`);
  } else {
    console.log(`  [失败] ${name}${detail ? ' —— ' + detail : ''}`);
    failures++;
  }
}

// 注释里可以描述旧实现，但代码里不能再出现这些接口。
const codeOnly = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^[ \t]*\/\/.*$/gm, '');

/* ---------- 1. 不再拼接/写入 HTML ---------- */

console.log('');
console.log('注入面');

const sinkPattern = /\b(?:innerHTML|outerHTML|insertAdjacentHTML|document\.write(?:ln)?)\b/g;
const sinks = codeOnly.match(sinkPattern) ?? [];

check('不再使用 innerHTML 等 HTML 写入接口', sinks.length === 0,
  sinks.length === 0 ? '动态内容一律走 textContent / setAttribute' : `发现 ${sinks.join(', ')}`);

const inlineHandlerPattern = /\son[a-z]+\s*=/gi;
const handlers = codeOnly.match(inlineHandlerPattern) ?? [];

check('代码里没有内联事件属性', handlers.length === 0,
  handlers.length === 0 ? '数据只进 data-* 属性，不进内联代码' : `发现 ${handlers.join(', ')}`);

/* ---------- 2. 每个 data-action 都要有处理函数 ---------- */

console.log('');
console.log('动作接线');

// 从 actions 对象里取键。它是唯一的分发表，写错一个键就是一个点不动的死按钮 ——
// 而"点了没反应"在浏览器里不会有任何报错，只能靠这种结构性检查发现。
const actionsBlock = codeOnly.match(/const actions\s*=\s*\{([\s\S]*?)\n\};/);
const actionHandlers = new Set(
  (actionsBlock ? actionsBlock[1].matchAll(/^\s*'?([a-z][a-z-]*)'?\s*:/gm) : []).map(m => m[1]));

const usedInJs = new Set([
  ...[...codeOnly.matchAll(/'data-action':\s*'([a-z][a-z-]*)'/g)].map(m => m[1]),
  ...[...codeOnly.matchAll(/data-action="([a-z][a-z-]*)"/g)].map(m => m[1]),
]);

const htmlPath = join(here, '..', 'src', 'ClassShout.RelayServer', 'wwwroot', 'index.html');
const htmlSource = readFileSync(htmlPath, 'utf8');
const usedInHtml = new Set([...htmlSource.matchAll(/data-action="([a-z-]+)"/g)].map(m => m[1]));

const used = new Set([...usedInJs, ...usedInHtml]);
const missing = [...used].filter(a => !actionHandlers.has(a));

check('每个 data-action 都有处理函数', missing.length === 0,
  missing.length === 0
    ? `共 ${used.size} 个动作（页面 ${usedInHtml.size} 个、脚本 ${usedInJs.size} 个），全部已接线`
    : `没有处理函数：${missing.join(', ')}`);

// 反过来也查一遍：定义了却没人用的动作多半是改名改了一半
const unused = [...actionHandlers].filter(a => !used.has(a));
check('没有定义了却没人用的动作', unused.length === 0,
  unused.length === 0 ? '无冗余分支' : `无人调用：${unused.join(', ')}`);

/* ---------- 3. 脚本能在最小 DOM 桩件下加载 ---------- */

console.log('');
console.log('启动路径');

const stubElement = {
  addEventListener() { },
  focus() { },
  classList: { add() { }, remove() { }, toggle() { } },
  setAttribute() { },
  appendChild() { },
};
const sandbox = {
  document: {
    addEventListener() { },
    getElementById: () => stubElement,
    querySelectorAll: () => [],
    createElement: () => stubElement,
    body: { appendChild() { } },
  },
  sessionStorage: { getItem: () => null, setItem() { }, removeItem() { } },
  setTimeout,
  console,
};

vm.createContext(sandbox);

let bootError = null;
try {
  vm.runInContext(source, sandbox);
} catch (error) {
  bootError = error;
}

check('app.js 能在最小 DOM 桩件下完成加载与启动', bootError === null,
  bootError === null ? '未触发 DOM API 以外的依赖' : String(bootError && bootError.message ? bootError.message : bootError));

/* ---------- 4. 结论 ---------- */

console.log('');
if (failures === 0) {
  console.log('全部通过。');
  process.exit(0);
}

console.log(`存在 ${failures} 项失败。`);
process.exit(1);
