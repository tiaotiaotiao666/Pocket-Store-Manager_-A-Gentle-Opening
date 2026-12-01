/**
 * 在 TS（编译为 CommonJS）与测试（Vite/ESM 转译）两种运行方式下都能安全加载仓库里的
 * `.cjs` 事实源（Composer、合同校验器）。两种环境的 `require` 可见性不同，所以这里做一次收敛，
 * 而不是在业务代码里到处写 `require`。
 */

import { createRequire } from 'node:module';
import { resolve } from 'node:path';

let cached: NodeRequire | null = null;

function loader(): NodeRequire {
  if (cached) return cached;
  // tsc 产物是 CommonJS：直接用模块自带的 require。
  if (typeof require === 'function') {
    cached = require;
    return cached;
  }
  // 测试运行在 ESM 语义下：用 createRequire 挂到当前工作目录上（不需要 import.meta）。
  cached = createRequire(resolve(process.cwd(), 'cloud-export-cjs-loader.cjs'));
  return cached;
}

export function loadCjs<T = unknown>(absolutePath: string): T {
  return loader()(absolutePath) as T;
}
