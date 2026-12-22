import { describe, it } from 'node:test';
import assert from 'node:assert';
import { cutCause, importPaths } from '../src/detective.ts';
import { overclaimsSuccess } from '../src/reporter.ts';

const SIZE = 200_000;

describe('linear-time string handling', () => {
  it('trims trailing punctuation on a 200,000-character input within 2 seconds', () => {
    const input = `${'a'.repeat(10)}${' ,;:-'.repeat(SIZE / 5)}x y`;
    const started = Date.now();
    const result = cutCause(input, 1);
    assert.ok(Date.now() - started < 2000);
    assert.strictEqual(result, `${'a'.repeat(10)}.`);
  });

  it('trims trailing separators from a truncated cause', () => {
    assert.strictEqual(cutCause('one two, three four', 2), 'one two.');
    assert.strictEqual(cutCause('one - two three', 1), 'one.');
  });

  it('finds relative imports on a 200,000-character input within 2 seconds', () => {
    const noise = `${'import '.repeat(SIZE / 7)}`;
    const source = `import x from './a.ts';\n${noise}\nconst y = await import( "../b.ts" );`;
    const started = Date.now();
    const found = importPaths(source);
    assert.ok(Date.now() - started < 2000);
    assert.deepStrictEqual(found, ['./a.ts', '../b.ts']);
  });

  it('ignores non-relative imports', () => {
    assert.deepStrictEqual(importPaths("import a from 'pkg';import b from '.x/y';import c from './';"), []);
  });

  it('detects overclaims on a 200,000-character opening within 2 seconds', () => {
    const facts = { errors: [{ kind: 'x' }] } as unknown as Parameters<typeof overclaimsSuccess>[1];
    const opening = `all ${'word '.repeat(SIZE / 5)}`;
    const started = Date.now();
    assert.strictEqual(overclaimsSuccess(opening, facts), false);
    assert.ok(Date.now() - started < 2000);
    assert.strictEqual(overclaimsSuccess('All the runs finished successfully.', facts), true);
    assert.strictEqual(overclaimsSuccess('Completed, with all of them fine', facts), true);
    assert.strictEqual(overclaimsSuccess('No errors today', facts), true);
    assert.strictEqual(overclaimsSuccess('all one two three four five six success', facts), false);
  });
});
