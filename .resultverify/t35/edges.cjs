'use strict';
/** t35：判「真依赖」还是「仅再导出/仅声明」——逐个关键边看导入符号在文件里被用了没有。 */
const fs = require('fs');
const path = require('path');

const ROOT = process.cwd();
const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');

function showEdges(fromFile, toBasenames) {
  const text = read(fromFile);
  const lines = text.split(/\r?\n/);
  console.log('==== ' + fromFile + ' ====');
  lines.forEach((line, index) => {
    if (!/require\(|from '/.test(line)) return;
    if (!toBasenames.some((name) => line.includes(name))) return;
    // 打印 import 语句块（可能是多行解构），并附上该块被导入的符号在文件其它位置的使用行号
    const start = index;
    let end = index;
    if (!line.includes(';') && !line.trim().endsWith(')')) {
      let cursor = index + 1;
      while (cursor < lines.length && !/;/.test(lines[cursor]) && cursor < index + 12) cursor += 1;
      end = cursor;
    }
    const block = lines.slice(start, end + 1).join(' ').replace(/\s+/g, ' ');
    const symbols = [...block.matchAll(/([A-Za-z_$][A-Za-z0-9_$]*)/g)]
      .map((m) => m[1])
      .filter((name) => /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name) && !['require', 'const', 'from', 'module', 'exports'].includes(name));
    const used = [];
    for (const symbol of new Set(symbols)) {
      const occurrences = [];
      lines.forEach((row, rowIndex) => {
        if (rowIndex >= start && rowIndex <= end) return;
        if (new RegExp('\\b' + symbol.replace(/[$]/g, '\\$') + '\\b').test(row)) occurrences.push(rowIndex + 1);
      });
      if (occurrences.length > 0) used.push(symbol + '→行 ' + occurrences.slice(0, 5).join(',') + (occurrences.length > 5 ? '…(' + occurrences.length + ')' : ''));
    }
    console.log('  ' + (start + 1) + ': ' + block.slice(0, 150));
    console.log('     实际再用到: ' + (used.length ? used.join(' | ') : '【无 —— 仅导入/再导出】'));
  });
}

showEdges('desktop/frontend-reconstruct/dry-run.cjs', ['repair', 'compare', 'materialize']);
showEdges('server/src/agent/frontend-reconstruct/capabilities.ts', ['schema', 'types', 'errors', 'page-facts', 'capabilities.snapshot']);
showEdges('server/src/agent/frontend-reconstruct/page-facts.ts', ['schema', 'types', 'errors', 'contract.generated']);
showEdges('desktop/frontend-reconstruct/index.cjs', ['repair', 'render', 'schema', 'materialize', 'dry-run', 'compare', 'verify-runtime', 'workspace', 'registry-overlay', 'static-preview', 'verification-status', 'contract.generated']);
showEdges('desktop/frontend-reconstruct/base-candidate.cjs', ['materialize', 'workspace']);
showEdges('desktop/frontend-reconstruct/compare.cjs', ['render', 'schema']);
