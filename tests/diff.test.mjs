import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInThisContext } from 'node:vm';

runInThisContext(readFileSync(new URL('../web/diff.js', import.meta.url), 'utf8'));
const { canEdit, diffLines, fromTextarea, withContext } = globalThis;

const short = (lines) => lines.map((l) => ({ same: ' ', add: '+', del: '-' })[l.type] + l.text).join('|');
const side = (lines, skip) => lines.filter((l) => l.type !== skip).map((l) => l.text).join('\n');

test('changes, new files and emptied files', () => {
  assert.equal(short(diffLines('a\nb\nc', 'a\nx\nc')), ' a|-b|+x| c');
  assert.equal(short(diffLines('', 'a\nb')), '+a|+b');
  assert.equal(short(diffLines('a', '')), '-a');
  assert.equal(short(diffLines('a\nb', 'a\nb')), ' a| b');
  assert.deepEqual(diffLines('a\nc', 'a\nb\nc')[2], { type: 'same', text: 'c', oldLine: 2, newLine: 3 });
});

test('both sides can be rebuilt from the result', () => {
  let seed = 7;
  const random = (n) => (seed = (seed * 48271) % 2147483647) % n;
  for (let round = 0; round < 300; round++) {
    const text = () => Array.from({ length: 1 + random(12) }, () => 'abcd'[random(4)]).join('\n');
    const [a, b] = [text(), text()];
    const lines = diffLines(a, b);
    assert.equal(side(lines, 'add'), a);
    assert.equal(side(lines, 'del'), b);
  }
  const big = (c) => Array.from({ length: 3000 }, (_, i) => c + i).join('\n');
  assert.equal(side(diffLines(big('a'), big('b')), 'del'), big('b'));
});

test('distant unchanged lines become a gap', () => {
  const lines = Array.from({ length: 20 }, (_, i) => String(i));
  const changed = lines.with(10, 'x');
  const shown = withContext(diffLines(lines.join('\n'), changed.join('\n')), 3);
  assert.deepEqual(shown.map((l) => l.count ?? l.type[0]).join(''), '7sssdasss6');
});

test('edited text keeps its line breaks', () => {
  assert.equal(fromTextarea('a\nb', 'x\r\ny'), 'a\r\nb');
  assert.equal(fromTextarea('a\nb', 'x\ny'), 'a\nb');
  assert.deepEqual(['', 'a\nb', 'a\r\nb\r\n', 'a\r\nb\n', 'a\rb'].map(canEdit), [true, true, true, false, false]);
});
