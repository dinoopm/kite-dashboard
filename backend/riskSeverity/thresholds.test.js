const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { fileRuleVersion, ruleFingerprint } = require('../signals/audit');

const FILE = path.join(__dirname, 'thresholds.ts');
const source = fs.readFileSync(FILE, 'utf8');

// Vercel's bundler crashes on a file that is both an ES module and CommonJS,
// so one `export` here fails every deployment (27 Oct to 25 Dec 2026).
test('thresholds.ts stays CommonJS only', () => {
  assert.match(source, /^module\.exports = /m);
  assert.doesNotMatch(source, /^\s*(export|import)\s/m);
});

test('dropping `export` from the type did not start a new rule version', () => {
  const asFirstWritten = source.replace(/^type SeverityThresholds/, 'export type SeverityThresholds');
  assert.notEqual(asFirstWritten, source);
  assert.equal(fileRuleVersion('x', [FILE]), ruleFingerprint('x', [asFirstWritten]));
});

test('a changed threshold still starts a new rule version', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'thresholds-'));
  try {
    const copy = path.join(root, 'riskSeverity', 'thresholds.ts');
    fs.mkdirSync(path.dirname(copy));
    fs.writeFileSync(copy, source);
    assert.equal(fileRuleVersion('x', [copy]), fileRuleVersion('x', [FILE]));
    fs.writeFileSync(copy, source.replace('vixCautionMax: 20', 'vixCautionMax: 21'));
    assert.notEqual(fileRuleVersion('x', [copy]), fileRuleVersion('x', [FILE]));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
