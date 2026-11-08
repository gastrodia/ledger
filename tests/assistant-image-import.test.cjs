/* eslint-disable @typescript-eslint/no-require-imports -- isolated image import contracts. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const ts = require('typescript');
const crypto = require('node:crypto');
function load(file, deps = {}) {
  const exports = {};
  vm.runInNewContext(ts.transpileModule(fs.readFileSync(file, 'utf8'), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText, { exports, Date, JSON, Number, Error,
    require: id => { const contract = require('./helpers/assistant-contracts.cjs')(id); if (contract) return contract; assert.ok(id in deps, id); return deps[id]; },
  });
  return exports;
}
const assistant = load('lib/assistant.ts');
const images = load('lib/assistant-images.ts');
const imports = load('lib/assistant-image-import.ts', { '@/lib/assistant': assistant, '@/lib/assistant-images': images });
const image = 'data:image/png;base64,YWJj';
const row = { type: 'expense', amount_cents: 1200, category_id: null, member_id: null,
  transaction_date: '2026-10-03', description: '好友甲', payment_method: null, note: '' };
const source = (image_index, row_index, time = '11:47', transaction_id = null) => ({ image_index, row_index, time: time === null ? null : typeof time === 'string' ? { start: time, end: null } : time, transaction_id, kind: 'statement' });
const plan = drafts => ({ action: 'record', reply: '请核对后确认', drafts, query: null, update: null });
const merge = drafts => imports.mergeAssistantImageImport(plan(drafts), 2);

test('a statement containing a zero refunded row preserves five paid transactions including one cent', () => {
  const amounts = [2000, 1, -0, 33150, 1000, 980];
  const descriptions = ['商户甲', '家居商品甲', '退款商品乙', '火车票', '餐饮商户乙', '扫码付款商户丙'];
  const drafts = amounts.map((amount_cents, index) => ({ ...row, amount_cents, description: descriptions[index],
    transaction_date: index === 0 ? '2026-10-04' : index === 1 ? '2026-10-03' : '2026-10-02',
    note: index === 1 ? '等待确认收货' : index === 2 ? '有退款' : '', source: source(1, index + 1) }));
  const original = { ...plan(drafts), reply: '已识别 6 笔，请核对。' };
  const result = imports.mergeAssistantImageImport(original, 1);
  const accepted = assistant.validatePlan(result.output, [], [], crypto.randomUUID);
  assert.equal(accepted.drafts.length, 5);
  assert.equal(accepted.drafts.reduce((sum, draft) => sum + draft.amount_cents, 0), 37131);
  assert.equal(accepted.drafts[1].amount_cents, 1);
  assert.match(accepted.drafts[1].note, /等待确认收货/);
  assert.equal(accepted.drafts.map(draft => draft.description).join(), descriptions.filter((_, index) => index !== 2).join());
  assert.match(accepted.reply, /5 笔待确认草稿/);
  assert.match(imports.assistantImageImportReply(result.summary), /忽略 1 条零金额/);
  assert.doesNotMatch(accepted.reply, /6 笔/);
  assert.equal(result.summary.extracted_count, 6);
  assert.equal(result.summary.skipped_zero_amounts, 1);
  assert.equal(result.summary.removed_duplicates, 0);
  assert.equal(result.summary.retained_count, 5);
  assert.equal(images.restoreAssistantImportSummary(result.summary), result.summary);
  assert.equal(original.drafts.length, 6, 'recognition output remains immutable');
});

test('all-zero images return an explanatory chat without inventing dates or drafts', () => {
  const zero = { ...row, amount_cents: 0, transaction_date: '' };
  const result = imports.mergeAssistantImageImport(plan([zero, zero]), 1);
  const accepted = assistant.validatePlan(result.output, [], [], crypto.randomUUID);
  assert.equal(accepted.action, 'chat');
  assert.equal(accepted.drafts.length, 0);
  assert.equal(accepted.query, null);
  assert.equal(accepted.update, null);
  assert.equal(accepted.undo, null);
  assert.match(accepted.reply, /忽略 2 条/);
  assert.match(accepted.reply, /没有可生成/);
  assert.equal(result.summary.skipped_zero_amounts, 2);
  assert.equal(images.restoreAssistantImportSummary(result.summary), result.summary);
});

test('zero omission never repairs invalid financial rows, replies or competing commands', () => {
  const zero = { ...row, amount_cents: 0 };
  for (const patch of [{ amount_cents: -1 }, { amount_cents: 1.5 }, { amount_cents: Infinity },
    { transaction_date: '2026-02-30' }, { type: 'invalid' }]) {
    const result = imports.mergeAssistantImageImport(plan([zero, { ...row, ...patch }]), 1);
    assert.throws(() => assistant.validatePlan(result.output, [], [], crypto.randomUUID));
  }
  for (const patch of [{ reply: null }, { reply: 'x'.repeat(4001) }, { query: {} }, { update: {} }, { undo: {} }]) {
    assert.throws(() => imports.mergeAssistantImageImport({ ...plan([zero]), ...patch }, 1));
  }
  for (const patch of [{ type: 'invalid' }, { description: null }, { note: null }, { payment_method: 3 }]) {
    const invalid = imports.mergeAssistantImageImport(plan([{ ...zero, ...patch }]), 1);
    assert.throws(() => assistant.validatePlan(invalid.output, [], [], crypto.randomUUID));
  }
  const text = plan([zero]);
  assert.equal(imports.mergeAssistantImageImport(text, 0).output, text);
  assert.throws(() => assistant.validatePlan(text, [], [], crypto.randomUUID));
  assert.throws(() => assistant.confirmationRows([zero]));
  assert.equal(imports.mergeAssistantImageImport(plan(Array(21).fill(zero)), 1).summary.skipped_zero_amounts, 21);
  const oversized = plan(Array(21).fill(row));
  assert.equal(imports.mergeAssistantImageImport(oversized, 1).output, oversized);
  assert.equal(assistant.validatePlan(oversized, [], [], crypto.randomUUID).drafts.length, 21);
});

test('zero boundary rows do not break valid adjacent overlap matching or provenance accounting', () => {
  const result = merge([
    { ...row, description: '第一笔', source: source(1, 1) },
    { ...row, source: source(1, 2) },
    { ...row, amount_cents: 0, source: source(1, 3) },
    { ...row, amount_cents: 0, source: source(2, 1) },
    { ...row, source: source(2, 2) },
    { ...row, description: '最后一笔', source: source(2, 3) },
  ]);
  assert.equal(result.output.drafts.map(draft => draft.description).join(), '第一笔,好友甲,最后一笔');
  assert.equal(result.summary.extracted_count, 6);
  assert.equal(result.summary.skipped_zero_amounts, 2);
  assert.equal(result.summary.removed_duplicates, 1);
  assert.equal(result.summary.retained_count, 3);
  assert.equal(result.summary.review_required, false);
  assert.match(result.output.reply, /3 笔待确认草稿/);
  assert.equal(images.restoreAssistantImportSummary(result.summary), result.summary);
});

test('zero omission still finalizes accurate counts when original image provenance is invalid', () => {
  const result = merge([{ ...row, source: source(1, 1) }, { ...row, amount_cents: 0, source: source(1, 3) },
    { ...row, source: source(2, 1) }]);
  assert.equal(result.output.drafts.length, 2);
  assert.equal(result.summary.skipped_zero_amounts, 1);
  assert.equal(result.summary.removed_duplicates, 0);
  assert.equal(result.summary.review_required, true);
  assert.equal(images.restoreAssistantImportSummary(result.summary), result.summary);
});

test('restored image summaries accept legacy counts and reject invalid zero omission accounting', () => {
  const legacy = { image_count: 2, extracted_count: 3, removed_duplicates: 1, retained_count: 2,
    review_required: false, warnings: [] };
  assert.equal(images.restoreAssistantImportSummary(legacy), legacy);
  const current = { ...legacy, image_count: 1, skipped_zero_amounts: 1, removed_duplicates: 0 };
  assert.equal(images.restoreAssistantImportSummary(current), current);
  for (const patch of [{ skipped_zero_amounts: -1 }, { skipped_zero_amounts: 1.5 }, { skipped_zero_amounts: null },
    { skipped_zero_amounts: '1' }, { skipped_zero_amounts: Infinity }, { skipped_zero_amounts: 2 }, { image_count: 0 }]) {
    assert.equal(images.restoreAssistantImportSummary({ ...current, ...patch }), undefined);
  }
});

test('excluded-fragment summaries restore only valid original image references and evidence strings', () => {
  const summary = { image_count: 2, extracted_count: 1, removed_duplicates: 0, retained_count: 1,
    review_required: true, warnings: [], excluded_fragments: [{ image_index: 2, text: '底部商户 ¥…', reason: '金额被遮挡' }] };
  assert.equal(images.restoreAssistantImportSummary(summary), summary);
  for (const fragment of [null, { image_index: 0 }, { image_index: 3 }, { image_index: 1.5 }, { text: null },
    { text: 'x'.repeat(2001) }, { reason: null }, { reason: 'x'.repeat(1001) }]) {
    assert.equal(images.restoreAssistantImportSummary({ ...summary, excluded_fragments: [fragment && { ...summary.excluded_fragments[0], ...fragment }] }), undefined);
  }
  assert.equal(images.restoreAssistantImportSummary({ ...summary, excluded_fragments: {} }), undefined);
});

test('multi-image request accepts the old single-image contract and bounds count, individual size and total request size', () => {
  assert.equal(imports.assistantRequestImages({ image }).join(), image);
  assert.equal(imports.assistantRequestImages({ images: [image, image] }).length, 2);
  assert.equal(imports.assistantRequestImages({}).length, 0);
  const prefix = 'data:image/jpeg;base64,';
  const nearLimit = prefix + 'A'.repeat(images.MAX_ASSISTANT_IMAGE_LENGTH - prefix.length);
  assert.equal(imports.assistantRequestImages({ images: [nearLimit, nearLimit] }).length, 2);
  for (const body of [{ images: Array(6).fill(image) }, { images: image }, { images: [null] },
    { images: [image], image }, { image: null }, { images: ['https://private.example/image.png'] },
    { images: ['data:image/svg+xml;base64,YWJj'] }, { images: [nearLimit + 'A'] },
    { images: [nearLimit, nearLimit, image] }]) assert.throws(() => imports.assistantRequestImages(body));
});

test('two scrolling bill screenshots keep 14 independent rows, joining only the shared 12 yuan boundary', () => {
  // The amounts and boundary structure mirror the reported scroll overlap;
  // the descriptions are synthetic and no image or account is transmitted.
  const first = [
    ['咖啡店', 1279, '2026-10-08', '14:04'], ['旅行社', 200, '2026-10-04', '09:21'],
    ['商户甲', 20000, '2026-10-03', '20:03'], ['商户乙', 20000, '2026-10-03', '15:29'],
    ['码头', 2000, '2026-10-03', '13:47'], ['食堂', 36000, '2026-10-03', '13:32'],
    ['好友甲', 600, '2026-10-03', '11:47'], ['好友甲', 1200, '2026-10-03', '11:47'],
  ];
  const second = [first.at(-1), ['好友乙', 2300, '2026-10-02', '19:12'], ['商户丙', 23000, '2026-10-02', '09:33'],
    ['外卖', 2500, '2026-10-01', '20:21'], ['加油站', 10000, '2026-10-01', '18:52'],
    ['出行平台', 32518, '2026-09-30', '18:39'], ['生活服务', 2500, '2026-09-30', '18:14']];
  const drafts = [first, second].flatMap((entries, imageIndex) => entries.map(([description, amount_cents, transaction_date, time], index) => (
    { ...row, description, amount_cents, transaction_date, source: source(imageIndex + 1, index + 1, time) }
  )));
  const result = merge(drafts);
  assert.equal(result.summary.extracted_count, 15);
  assert.equal(result.summary.removed_duplicates, 1);
  assert.equal(result.summary.retained_count, 14);
  assert.equal(result.summary.review_required, false);
  assert.equal(result.output.drafts.length, 14);
  assert.equal(result.output.drafts.reduce((sum, draft) => sum + draft.amount_cents, 0), 154097);
  assert.equal(result.output.drafts.filter(draft => draft.description === '好友甲').map(draft => draft.amount_cents).join(), '600,1200');
  assert.equal(result.output.drafts.filter(draft => draft.amount_cents === 20000).length, 2);
  assert.equal(result.output.drafts.filter(draft => draft.amount_cents === 2500).length, 2);
  assert.equal(drafts.length, 15, 'the model response must not be mutated');
});

test('a complete multi-row suffix-prefix overlap joins adjacent screenshots and retains the original order', () => {
  const first = ['甲', '乙', '丙'].map((description, index) => ({ ...row, description, source: source(1, index + 1) }));
  const second = ['乙', '丙', '丁'].map((description, index) => ({ ...row, description, source: source(2, index + 1) }));
  const result = merge([...first, ...second]);
  assert.equal(result.summary.removed_duplicates, 2);
  assert.equal(result.output.drafts.map(draft => draft.description).join(), '甲,乙,丙,丁');
});

test('only neighboring screenshot boundaries qualify, never matching rows in the middle or non-neighboring images', () => {
  const middle = merge([{ ...row, description: '开头交易', source: source(1, 1) }, { ...row, source: source(1, 2) }, { ...row, description: '其他交易', source: source(1, 3) },
    { ...row, source: source(2, 1) }]);
  assert.equal(middle.summary.removed_duplicates, 0);
  const separated = imports.mergeAssistantImageImport(plan([{ ...row, source: source(1, 1) },
    { ...row, source: source(3, 1) }]), 3);
  assert.equal(separated.summary.removed_duplicates, 0);
});

test('three reverse-uploaded eight-row statements merge 24 visible rows into 17 unique drafts before the cap', () => {
  // Anonymized reproduction of 2-row and 5-row overlaps in reverse upload order.
  const entries = Array.from({ length: 17 }, (_, index) => ({ ...row,
    description: `测试交易${index}`, amount_cents: 1000 + index,
    source: source(1, index + 1, `12:${String(index).padStart(2, '0')}`) }));
  for (const starts of [[9, 3, 0], [0, 3, 9]]) {
    const drafts = starts.flatMap((start, imageIndex) => entries.slice(start, start + 8)
      .map((entry, index) => ({ ...entry, source: { ...entry.source, image_index: imageIndex + 1, row_index: index + 1 } })));
    const result = imports.mergeAssistantImageImport(plan(drafts), 3);
    assert.equal(result.summary.extracted_count, 24);
    assert.equal(result.summary.removed_duplicates, 7);
    assert.equal(result.summary.retained_count, 17);
    assert.equal(result.summary.review_required, false);
    const accepted = assistant.validatePlan(result.output, [], [], crypto.randomUUID);
    assert.equal(accepted.drafts.length, 17);
    assert.equal(new Set(accepted.drafts.map(d => d.description)).size, 17);
    assert.deepEqual(Array.from(accepted.drafts, d => d.amount_cents).sort((a, b) => a - b), entries.map(d => d.amount_cents));
    assert.deepEqual(Array.from(accepted.drafts.slice(0, 8), d => d.description), entries.slice(starts[0], starts[0] + 8).map(d => d.description));
    assert.equal(drafts.length, 24);
  }
});

test('reverse boundaries keep conflicting or ambiguous rows and do not infer a scrolling direction', () => {
  const make = (description, image, index, patch = {}) => ({ ...row, description, source: source(image, index), ...patch });
  const reversed = merge([make('乙', 1, 1), make('丙', 1, 2), make('甲', 2, 1), make('乙', 2, 2)]);
  assert.equal(reversed.summary.removed_duplicates, 1);
  assert.equal(reversed.output.drafts.map(d => d.description).join(), '乙,丙,甲');
  for (const patch of [{ member_id: 'other-member' }, { payment_method: '支付宝' }, { source: source(2, 2, '12:48') }]) {
    const result = merge([make('乙', 1, 1, { member_id: 'member', payment_method: '微信' }), make('丙', 1, 2),
      make('甲', 2, 1), make('乙', 2, 2, patch)]);
    assert.equal(result.summary.removed_duplicates, 0);
  }
  const ambiguous = merge([make('乙', 1, 1), make('乙', 1, 2), make('丙', 1, 3), make('甲', 2, 1), make('乙', 2, 2)]);
  assert.equal(ambiguous.summary.removed_duplicates, 0);
  assert.equal(ambiguous.summary.review_required, true);
  const twoEnds = merge([make('甲', 1, 1), make('乙', 1, 2), make('乙', 2, 1), make('甲', 2, 2)]);
  assert.equal(twoEnds.summary.removed_duplicates, 0);
  assert.match(twoEnds.summary.warnings.join(), /重叠方向/);
});

test('same merchant and amount without matching printed time or transaction ID remain as separate drafts', () => {
  for (const sourcePatch of [{ time: null }, { time: '11:48' }, { time: '11:47:00' },
    { time: null, transaction_id: 'order-other' }]) {
    const result = merge([{ ...row, source: source(1, 1) }, { ...row, source: { ...source(2, 1), ...sourcePatch } }]);
    assert.equal(result.summary.removed_duplicates, 0);
    assert.equal(result.output.drafts.length, 2);
  }
  const missing = merge([{ ...row, source: source(1, 1, null) }, { ...row, source: source(2, 1, null) }]);
  assert.equal(missing.summary.review_required, true);
  assert.match(missing.summary.warnings.join(), /时间或交易单号/);
});

test('explicitly different payment methods or members prevent boundary deletion even with matching minute or order ID', () => {
  for (const evidence of [['11:47', null], [null, 'printed-order']]) {
    for (const [left, right] of [[{ payment_method: '微信' }, { payment_method: '支付宝' }],
      [{ member_id: 'member-a' }, { member_id: 'member-b' }]]) {
      const result = merge([{ ...row, ...left, source: source(1, 1, ...evidence) }, { ...row, ...right, source: source(2, 1, ...evidence) }]);
      assert.equal(result.summary.removed_duplicates, 0);
      assert.equal(result.output.drafts.length, 2);
      assert.equal(result.summary.review_required, true);
      assert.match(result.summary.warnings.join(), /冲突/);
    }
  }
});

test('same printed transaction ID can identify an overlap, but conflicting time or IDs never delete a row', () => {
  const shared = merge([{ ...row, source: source(1, 1, null, 'order-123') }, { ...row, source: source(2, 1, null, 'order-123') }]);
  assert.equal(shared.summary.removed_duplicates, 1);
  for (const patch of [{ time: '11:48', transaction_id: 'order-123' }, { time: '11:47', transaction_id: 'order-other' }]) {
    const result = merge([{ ...row, source: source(1, 1, '11:47', 'order-123') }, { ...row, source: { ...source(2, 1), ...patch } }]);
    assert.equal(result.summary.removed_duplicates, 0);
  }
});

test('independent receipts and unspecified image kinds do not merge from merchant, minute and amount alone', () => {
  for (const kind of ['receipt', 'unknown', undefined]) {
    const result = merge([{ ...row, source: { ...source(1, 1), kind } }, { ...row, source: { ...source(2, 1), kind } }]);
    assert.equal(result.summary.removed_duplicates, 0);
    assert.equal(result.output.drafts.length, 2);
    assert.equal(result.summary.review_required, true);
  }
  const mixed = merge([{ ...row, source: source(1, 1) }, { ...row, source: { ...source(2, 1), kind: 'receipt' } }]);
  assert.equal(mixed.summary.removed_duplicates, 0);
  const explicitOrder = merge([{ ...row, source: { ...source(1, 1, null, 'printed-unique-order'), kind: 'receipt' } },
    { ...row, source: { ...source(2, 1, null, 'printed-unique-order'), kind: 'receipt' } }]);
  assert.equal(explicitOrder.summary.removed_duplicates, 1);
});

test('same-image identical transactions are preserved and ambiguous occurrences on an overlap require review', () => {
  const drafts = [{ ...row, source: source(1, 1) }, { ...row, source: source(1, 2) }, { ...row, source: source(2, 1) }];
  const result = merge(drafts);
  assert.equal(result.summary.removed_duplicates, 0);
  assert.equal(result.output.drafts.length, 3);
  assert.equal(result.summary.review_required, true);
  assert.match(result.summary.warnings.join(), /相似交易/);
  assert.equal(imports.mergeAssistantImageImport(plan(drafts.slice(0, 2)), 1).output.drafts.length, 2);
});

test('missing, invalid or reordered source evidence is preserved with a visible review warning', () => {
  for (const patch of [undefined, null, source(3, 1), source(2, 2), source(2, 1, '25:00'), source(2, 1, null, ''),
    { ...source(2, 1), image_index: 1.2 }, { ...source(2, 1), kind: 'invented' }]) {
    const result = merge([{ ...row, source: source(1, 1) }, { ...row, source: patch }]);
    assert.equal(result.output.drafts.length, 2);
    assert.equal(result.summary.removed_duplicates, 0);
    assert.equal(result.summary.review_required, true);
  }
  const reversed = merge([{ ...row, source: source(2, 1) }, { ...row, source: source(1, 1) }]);
  assert.equal(reversed.summary.removed_duplicates, 0);
  assert.equal(reversed.summary.review_required, true);
  const noSource = merge([{ ...row }, { ...row }]);
  assert.equal(noSource.summary.removed_duplicates, 0);
  assert.equal(noSource.summary.retained_count, 2);
  assert.equal(noSource.summary.review_required, true);
});

test('different financial identities never merge even with matching printed time or order', () => {
  for (const patch of [{ type: 'income' }, { amount_cents: 600 }, { transaction_date: '2026-10-04' }, { description: '好友乙' },
    { amount_cents: 0 }, { amount_cents: 12.5 }, { transaction_date: '2026-02-30' }, { description: '' }]) {
    const result = merge([{ ...row, source: source(1, 1) }, { ...row, ...patch, source: source(2, 1) }]);
    assert.equal(result.summary.removed_duplicates, 0);
  }
});

test('all unique drafts are retained after boundary join without truncation', () => {
  const first = Array.from({ length: 20 }, (_, index) => ({ ...row, description: `交易 ${index}`, source: source(1, index + 1) }));
  const joined = merge([...first, { ...first.at(-1), source: source(2, 1) }]);
  assert.equal(joined.summary.removed_duplicates, 1);
  const accepted = assistant.validatePlan(joined.output, [], [], crypto.randomUUID);
  assert.equal(accepted.drafts.length, 20);
  assert.equal('source' in accepted.drafts[0], false, 'recognition evidence is not stored as financial data');
  const overLimit = merge([...first, { ...row, description: '新交易', source: source(2, 1) }]);
  assert.equal(overLimit.output.drafts.length, 21);
  assert.equal(assistant.validatePlan(overLimit.output, [], [], crypto.randomUUID).drafts.length, 21);
  assert.equal(merge(Array(41).fill(row)).output.drafts.length, 41);
});

test('all 100 visible rows from five repeated screenshots are read before merging independent review drafts', () => {
  const drafts = Array.from({ length: 5 }, (_, imageIndex) => Array.from({ length: 20 }, (_, index) => ({
    ...row, description: `交易 ${index}`, source: source(imageIndex + 1, index + 1),
  }))).flat();
  const result = imports.mergeAssistantImageImport(plan(drafts), 5);
  assert.equal(result.summary.extracted_count, 100);
  assert.equal(result.summary.removed_duplicates, 80);
  assert.equal(result.summary.retained_count, 20);
  assert.equal(assistant.validatePlan(result.output, [], [], crypto.randomUUID).drafts.length, 20);
});

test('text plans, queries and separate sends never share a global deduplication state', () => {
  const text = plan([{ ...row }, { ...row }]);
  assert.equal(imports.mergeAssistantImageImport(text, 0).output, text);
  const query = { ...text, action: 'query', drafts: [] };
  assert.equal(imports.mergeAssistantImageImport(query, 2).output, query);
  const drafts = [{ ...row, source: source(1, 1) }, { ...row, source: source(2, 1) }];
  assert.equal(merge(drafts).summary.removed_duplicates, 1);
  assert.equal(merge(drafts).summary.removed_duplicates, 1);
  const wrapped = imports.mergeAssistantImageImport([plan(drafts)], 2);
  assert.equal(wrapped.output.drafts.length, 1);
});

test('interval boundaries require matching starts, ends and precision even with a shared order ID', () => {
  const interval = { start: '19:33:14', end: '20:25:25' };
  const first = { ...row, source: source(1, 1, interval, 'same-order') };
  const matched = merge([first, { ...row, source: source(2, 1, { ...interval }, 'same-order') }]);
  assert.equal(matched.summary.removed_duplicates, 1);
  for (const time of [{ ...interval, end: '20:26:25' }, { ...interval, end: null }, { start: '19:33', end: '20:25' }]) {
    const result = merge([first, { ...row, source: source(2, 1, time, 'same-order') }]);
    assert.equal(result.summary.removed_duplicates, 0);
    assert.equal(result.output.drafts.length, 2);
  }
});
