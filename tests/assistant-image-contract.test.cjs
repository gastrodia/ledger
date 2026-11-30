/* eslint-disable @typescript-eslint/no-require-imports -- shared extraction boundary contracts. */
const test = require('node:test');
const assert = require('node:assert/strict');
const api = require('./helpers/assistant-contracts.cjs')('@/lib/assistant-image-contract');
const plain = value => JSON.parse(JSON.stringify(value));

test('printed instants and intervals retain both bounds, midnight and precision without coercion', () => {
  for (const time of [{ start: '12:15:27', end: '12:43:26' }, { start: '11:47', end: null }, { start: '23:59', end: '00:10' }]) {
    assert.deepEqual(plain(api.assistantImageTimeSchema.parse(time)), time);
  }
  for (const time of ['12:15:27 ~ 12:43:26', '11:47', { start: '24:00', end: null },
    { start: '11:47', end: '12:60' }, { start: '11:47' }, { start: null, end: '12:00' },
    { start: '11:47', end: null, duration: 10 }]) assert.equal(api.assistantImageTimeSchema.safeParse(time).success, false);
});

test('date evidence derives calendar parts from one quoted expression and rejects guessed or impossible dates', () => {
  for (const [evidence, year, month] of [['2026-10-15', 2026, 10], ['2026年10月15日', 2026, 10],
    ['2026/10/15', 2026, 10], ['2026.10.15', 2026, 10], ['2026年10月', 2026, 10],
    ['10月', null, 10], ['10月15日', null, 10], ['10/15', null, 10], ['2024-02-29', 2024, 2]]) {
    assert.deepEqual(plain(api.readAssistantImageDateEvidence({ source_image_index: 2, evidence }, 4)), { source_image_index: 2, evidence, year, month });
  }
  for (const evidence of ['2026-02-29', '2026-04-31', '2026-13-01', '0000-10-01', '10月\n2026-10-15',
    '2026-10-15 18:44:08', '2026年10月（推测）', '沿用月份', '15日', '10月32日']) {
    assert.throws(() => api.readAssistantImageDateEvidence({ source_image_index: 2, evidence }, 4));
  }
  for (const patch of [{ year: 2026 }, { month: 10 }, { source_image_index: 5 }]) {
    assert.throws(() => api.readAssistantImageDateEvidence({ source_image_index: 2, evidence: '10月', ...patch }, 4));
  }
});

test('checkpoint calendar metadata must still equal its quoted evidence', () => {
  const reference = api.readAssistantImageDateEvidence({ source_image_index: 2, evidence: '2026-10-15' }, 4);
  assert.deepEqual(plain(api.readAssistantImageDateContext(reference, 4)), plain(reference));
  for (const patch of [{ year: 2025 }, { year: null }, { month: 11 }, { evidence: '10月' }, { source_image_index: 5 }]) {
    assert.throws(() => api.readAssistantImageDateContext({ ...reference, ...patch }, 4));
  }
});

test('independent evidence checks occurrences and exact financial/time facts rather than self-reported coverage', () => {
  const rows = [
    { description: '商户甲', type: 'expense', amount_cents: 394, transaction_date: '2026-10-13', time: { start: '12:15:27', end: '12:43:26' } },
    { description: '商户乙', type: 'expense', amount_cents: 155, transaction_date: '2026-10-10', time: { start: '18:30:14', end: '18:48:22' } },
  ];
  const drafts = rows.map(({ time, ...row }) => ({ ...row, source: { time } }));
  const evidence = { start_row: 1, total_rows: 2, rows, fragments: [] };
  assert.deepEqual(plain(api.validateAssistantImageEvidence(evidence, drafts, 1, 2)), evidence);
  // Both candidate length and candidate total shrink together: the old
  // self-consistency check passed this omission, independent observation cannot.
  assert.throws(() => api.validateAssistantImageEvidence(evidence, drafts.slice(0, 1), 1, 1));
  for (const patch of [{ amount_cents: 154 }, { amount_cents: '155' }, { type: 'income' },
    { transaction_date: '2026-10-11' }, { time: { start: '18:30:14', end: null } },
    { time: { start: '18:30', end: '18:48' } }]) {
    assert.throws(() => api.validateAssistantImageEvidence({ ...evidence, rows: [rows[0], { ...rows[1], ...patch }] }, drafts, 1, 2));
  }
  for (const patch of [{ start_row: 2 }, { total_rows: 1 }, { rows: rows.toReversed() }, { rows: [rows[0], rows[0]] }]) {
    assert.throws(() => api.validateAssistantImageEvidence({ ...evidence, ...patch }, drafts, 1, 2));
  }
  const repeated = { ...evidence, rows: [rows[0], rows[0]] };
  assert.equal(api.validateAssistantImageEvidence(repeated, [drafts[0], drafts[0]], 1, 2).rows.length, 2, 'equal transactions remain separate occurrences');
});

test('a differing description needs review only when the independently observed transaction can be matched', () => {
  const first = { description: '地铁', type: 'expense', amount_cents: 345, transaction_date: '2026-11-18', time: { start: '15:49:27', end: '16:47:09' } };
  const second = { ...first, time: { start: '13:08:00', end: '14:11:37' } };
  const evidence = { start_row: 1, total_rows: 2, rows: [first, second], fragments: [] };
  const drafts = evidence.rows.map(({ time, ...row }) => ({ ...row, description: '深圳通乘车', source: { time } }));
  const checked = api.validateAssistantImageEvidence(evidence, drafts, 1, 2);
  assert.deepEqual(plain(api.assistantImageDescriptionsToReview(checked, drafts)), drafts);
  assert.deepEqual(plain(checked), evidence);
  assert.throws(() => api.validateAssistantImageEvidence(evidence, drafts.toReversed(), 1, 2), /第 1 笔.*开始时间/);

  const repeated = { ...evidence, rows: [first, first] };
  assert.throws(() => api.validateAssistantImageEvidence(repeated, [drafts[0], drafts[0]], 1, 2), /无法逐笔对应/);
  const withoutTime = { ...evidence, rows: [{ ...first, time: null }, { ...first, time: null }] };
  const withoutDraftTime = drafts.map(draft => ({ ...draft, source: { time: null } }));
  assert.throws(() => api.validateAssistantImageEvidence(withoutTime, withoutDraftTime, 1, 2), /无法逐笔对应/);
});
