const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readdirSync, readFileSync } = require('node:fs');
const { join, relative } = require('node:path');

const packageRoot = join(__dirname, '..');
const forbiddenPatterns = [
  new RegExp('c' + 'sair', 'i'),
  new RegExp('\u5357\u822a|\u503c\u673a|\u9009\u5ea7|\u9000\u5ea7'),
  new RegExp('\\b(?:air' + 'line|pass' + 'enger|fli' + 'ght|seat(?:ing)?)\\b', 'i'),
];

function sourceFiles(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return entry.name === 'dist' || entry.name === 'node_modules' ? [] : sourceFiles(path);
    if (path === __filename) return [];
    return /\.(?:ts|cjs|md)$/.test(entry.name) ? [path] : [];
  });
}

test('the browser Agent package contains no host-specific rules or fixtures', () => {
  const violations = sourceFiles(packageRoot).flatMap(path => {
    const content = readFileSync(path, 'utf8');
    return forbiddenPatterns.filter(pattern => pattern.test(content))
      .map(pattern => `${relative(packageRoot, path)}: ${pattern}`);
  });
  assert.deepEqual(violations, []);
});
