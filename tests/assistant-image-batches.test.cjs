/* eslint-disable @typescript-eslint/no-require-imports -- isolated image batch boundary and merge contracts. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const crypto = require('node:crypto');
const evidenceFixture = require('./helpers/image-evidence.cjs');

function fixture(provider = async () => { throw new Error('Unexpected provider request'); }, { realSdk = false, realEvidence = false, env = {}, now = () => Date.now() } = {}) {
  const cache = new Map();
  const calls = [];
  const logs = [];
  let lastWire;
  const bailian = {
    BAILIAN_ASSISTANT_MODEL: 'test-vision-model',
    BailianError: class extends Error {},
    bailianObjectStream: async (...args) => { calls.push(args); lastWire = await provider(...args); return lastWire; },
  };
  function load(file) {
    if (cache.has(file)) return cache.get(file);
    const exports = {};
    cache.set(file, exports);
    vm.runInNewContext(ts.transpileModule(fs.readFileSync(file, 'utf8'), {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
    }).outputText, {
      exports, Date: class extends Date { static now() { return now(); } }, JSON, Number, Error, TypeError, structuredClone, AbortSignal, AbortController, Buffer,
      URL, Headers, Request, Response, ReadableStream, TransformStream, TextEncoder, TextDecoder,
      Uint8Array, setTimeout, clearTimeout,
      fetch: async (url, init) => {
        const call = { url: String(url), init, body: JSON.parse(init.body) };
        calls.push(call);
        const response = await provider(call);
        lastWire = await evidenceFixture.responseWire(response);
        return response;
      },
      process: { env: { DASHSCOPE_API_KEY: 'batch-sdk-fixture-secret', ...env }, version: process.version, versions: process.versions }, console: { info: (...args) => logs.push(args), error() {}, warn() {} },
      require: id => {
        if (id === '@/lib/assistant-image-evidence' && !realEvidence) return { generateAssistantImageEvidence: async input => evidenceFixture.fromWire(lastWire, input.page) };
        if (id === '@/lib/bailian' && !realSdk) return bailian;
        if (id.startsWith('@/')) return load(path.join(process.cwd(), `${id.slice(2)}.ts`));
        if (id === 'node:crypto' || id === 'crypto') return crypto;
        if (id.startsWith('node:')) return require(id);
        if (id === 'ai' || id === 'zod' || id === '@ai-sdk/openai-compatible') return require(id);
        throw new Error(`Unexpected dependency ${id}`);
      },
    }, { filename: file });
    return exports;
  }
  return { ...load(path.resolve('lib/assistant-image-batches.ts')), calls, logs,
    ...(realSdk ? { adapter: load(path.resolve('lib/bailian.ts')) } : {}),
  };
}

const plain = value => JSON.parse(JSON.stringify(value));
const images = Array.from({ length: 5 }, (_, index) => `data:image/png;base64,${Buffer.from(`image-${index + 1}`).toString('base64')}`);
const categories = [
  { id: '00000000-0000-4000-8000-000000000001', name: '餐饮', type: 'expense', icon: 'PRIVATE_ICON' },
  { id: '00000000-0000-4000-8000-000000000002', name: '工资', type: 'income' },
];
const members = [{ id: '00000000-0000-4000-8000-000000000003', name: '本人', avatar: 'PRIVATE_AVATAR' }];
const input = {
  today: '2026-10-09', message: '识别截图账单', images,
  history: [{ role: 'user', content: 'PRIVATE_OLD_CHAT' }],
  draftBatch: { batch_id: 'PRIVATE_PENDING_BATCH' }, savedBatch: { batch_id: 'PRIVATE_SAVED_BATCH' },
};
const source = (image_index = 1, row_index = 1, time = '11:47', transaction_id = null) => ({
  image_index, row_index, time: time === null ? null : typeof time === 'string' ? { start: time, end: null } : time, transaction_id, kind: 'statement',
});
const row = { type: 'expense', amount_cents: 1200, category: 1, member: null, date: '2026-10-03',
  description: '早餐店', payment_method: null, note: '', source: source() };
const reference = context => context == null ? context : { source_image_index: context.source_image_index, evidence: context.evidence };
const wire = (drafts, patch = {}) => ({ action: 'record', outcome: 'complete', date_context: null, date_dependency: null, reply: '请核对后确认入账。', drafts, total_rows: drafts.length, ...patch,
  ...('date_context' in patch ? { date_context: reference(patch.date_context) } : {}),
  ...('date_dependency' in patch ? { date_dependency: reference(patch.date_dependency) } : {}),
});
const args = (imageIndex = 0, patch = {}) => ({ input, categories, members, imageIndex, ...patch });
const completed = (api, index, drafts) => evidenceFixture.attest(api.buildAssistantImageBatch(args(index)).expandOutput(wire(drafts)));
const empty = (api, index, outcome = 'empty', reply = '本图没有收支交易。') => evidenceFixture.attest(api.buildAssistantImageBatch(args(index))
  .expandOutput({ action: 'chat', outcome, date_context: null, date_dependency: null, reply, drafts: [] }));
const finalize = (api, results, imageCount) => api.finalizeAssistantImageBatches(results, imageCount, categories, members);

test('a batch isolates target pixels and includes no other image or historical account context', () => {
  const api = fixture();
  for (let index = 0; index < images.length; index++) {
    const request = api.buildAssistantImageBatch(args(index));
    const serialized = JSON.stringify(request.messages);
    for (const marker of ['PRIVATE_OLD_CHAT', 'PRIVATE_PENDING_BATCH', 'PRIVATE_SAVED_BATCH', 'PRIVATE_ICON',
      'PRIVATE_AVATAR', ...categories.map(value => value.id), ...members.map(value => value.id)]) {
      assert.equal(serialized.includes(marker), false, `unexpected account context: ${marker}`);
    }
    const files = request.messages.flatMap(message => Array.isArray(message.content)
      ? message.content.filter(part => part.type === 'file').map(part => part.data) : []);
    assert.deepEqual(Array.from(files), [images[index]]);
    assert.ok(serialized.includes(input.message));
    assert.ok(serialized.includes(input.today));
  }
});

test('batch instructions constrain preceding-image context and require evidence for cross-image dates', () => {
  const request = fixture().buildAssistantImageBatch(args(2));
  const text = request.messages.map(message => typeof message.content === 'string' ? message.content
    : message.content.filter(part => part.type === 'text').map(part => part.text).join('\n')).join('\n');
  assert.match(text, /(?:上下文|参考)/);
  assert.match(text, /(?:目标|当前)/);
  assert.match(text, /(?:日期|月份)/);
  assert.match(text, /可靠连续证据/);
  assert.match(text, /needs_clarification/);
  assert.match(text, /(?:不能|不得).{0,12}(?:猜|编造|推断)/);
});

test('batch image indexes must be valid integers within the uploaded image set', () => {
  const api = fixture();
  for (const imageIndex of [-1, 5, 1.5, NaN, undefined]) {
    assert.throws(() => api.buildAssistantImageBatch({ ...args(), imageIndex }));
  }
  assert.throws(() => api.buildAssistantImageBatch(args(0, { input: { ...input, images: [] } })));
});

test('compact output references expand to known IDs and local target provenance maps to global image index', async () => {
  const request = fixture().buildAssistantImageBatch(args(3));
  const raw = wire([{ ...row, member: 1, source: source(1, 1) }]);
  assert.equal((await request.schema.validate(raw)).success, true);
  const result = request.expandOutput(raw);
  assert.equal(result.image_index, 4);
  assert.equal(result.outcome, 'complete');
  assert.equal(result.output.drafts[0].source.image_index, 4);
  assert.equal(result.output.drafts[0].source.row_index, 1);
  assert.equal(result.output.drafts[0].category_id, categories[0].id);
  assert.equal(result.output.drafts[0].member_id, members[0].id);
  assert.equal(result.output.drafts[0].transaction_date, row.date);
  assert.equal(result.output.query, null);
  assert.equal(result.output.update, null);
  assert.equal(result.output.undo, null);
  assert.equal(raw.drafts[0].source.image_index, 1, 'expansion must not mutate provider data');
});

test('batch output cannot silently retain missing, malformed, context-only or non-contiguous provenance', async () => {
  const request = fixture().buildAssistantImageBatch(args(1));
  for (const badSource of [undefined, null, {}, 'invalid', source(2, 1), source(3, 1), source(1, 1, '25:00'), { ...source(1, 1), transaction_id: '   ' }]) {
    const raw = wire([{ ...row, source: badSource }]);
    assert.equal((await request.schema.validate(raw)).success, false, `invalid source: ${JSON.stringify(badSource)}`);
    assert.throws(() => request.expandOutput(raw));
  }
  for (const indexes of [[1,1],[1,3],[2,1]]) {
    const raw = wire(indexes.map(index => ({ ...row, source: source(1,index) })));
    assert.equal((await request.schema.validate(raw)).success, false);
  }

});

test('outcome agrees with record/chat shape and never accepts foreign references or extra commands', async () => {
  const request = fixture().buildAssistantImageBatch(args());
  for (const raw of [
    wire([]), wire([row], { outcome: 'empty' }), wire([row], { outcome: 'needs_clarification' }),
    wire([row], { action: 'chat' }), wire([], { action: 'chat', outcome: 'complete' }),
    wire([row], { outcome: 'unknown' }), wire([row], { query: {} }),
    wire([{ ...row, category: categories[0].id }]), wire([{ ...row, category: 3 }]),
    wire([{ ...row, member: 'foreign-member' }]), wire([{ ...row, member: 2 }]),
  ]) {
    assert.equal((await request.schema.validate(raw)).success, false);
    assert.throws(() => request.expandOutput(raw));
  }
  assert.equal((await request.schema.validate({ action: 'chat', outcome: 'empty', date_context: null, date_dependency: null, reply: '只有零金额记录。', drafts: [] })).success, true);
});

test('validated date evidence can continue into a target-only batch without older image payloads', () => {
  const api = fixture();
  const dateContext = { year: 2026, month: 10, source_image_index: 1, evidence: '2026年10月' };
  const request = api.buildAssistantImageBatch(args(2, { dateContext }));
  const result = request.expandOutput(wire([{ ...row, source: source(1, 1) }], { date_context: reference(dateContext), date_dependency: reference(dateContext) }));
  assert.deepEqual(plain(result.date_context), dateContext);
  assert.ok(JSON.stringify(request.messages).includes('2026年10月'));
  const files = request.messages.flatMap(message => Array.isArray(message.content)
    ? message.content.filter(part => part.type === 'file').map(part => part.data) : []);
  assert.deepEqual(Array.from(files), [images[2]]);
  const newHeader = { year: 2026, month: 9, source_image_index: 3, evidence: '2026年9月' };
  const changed = request.expandOutput(wire([{ ...row, date: '2026-09-30', source: source(1, 1) }], { date_context: newHeader }));
  assert.deepEqual(plain(changed.date_context), newHeader, 'a visible target header supersedes the carried month');
});

test('date context cannot invent unseen headers, alter earlier quotations, or survive an uncertain target', async () => {
  const api = fixture();
  const dateContext = { year: 2026, month: 10, source_image_index: 1, evidence: '2026年10月' };
  const request = api.buildAssistantImageBatch(args(2, { dateContext }));
  const target = [{ ...row, source: source(1, 1) }];
  for (const context of [undefined, {}, { ...dateContext, evidence: '2026年10月（推测）' },
    { ...dateContext, source_image_index: 4 }, { ...dateContext, month: 11 },
    { ...dateContext, evidence: '2026年11月' }, { ...dateContext, year: 2025 },
    { ...dateContext, evidence: '2026-02-30', month: 2 },
    { ...dateContext, month: 13 }, { ...dateContext, year: 999 },
    { ...dateContext, year: null, evidence: '沿用月份' },
    { ...dateContext, source_image_index: 0 }, { ...dateContext, extra: 'unexpected' }]) {
    const raw = wire(target, { date_context: context });
    assert.equal((await request.schema.validate(raw)).success, false, `invalid date context: ${JSON.stringify(context)}`);
    assert.throws(() => request.expandOutput(raw));
  }
  assert.throws(() => api.buildAssistantImageBatch(args(2)).expandOutput(wire(target, { date_context: reference(dateContext), date_dependency: reference(dateContext) })));
  assert.throws(() => api.buildAssistantImageBatch(args(0, { dateContext })));
  assert.throws(() => request.expandOutput(wire([], {
    action: 'chat', outcome: 'needs_clarification', date_context: reference(dateContext), date_dependency: null,
  })));
});

test('the provider date schema encodes actual quotation sources and excludes clocks from calendar evidence', () => {
  const api = fixture();
  const dateContext = { source_image_index: 1, evidence: '2026年10月', year: 2026, month: 10 };
  const ownOnly = api.buildAssistantImageBatch(args(2)).schema.jsonSchema.properties;
  assert.equal(ownOnly.date_dependency.type, 'null');
  assert.equal(ownOnly.date_context.anyOf[0].properties.source_image_index.const, 3);
  const pattern = new RegExp(ownOnly.date_context.anyOf[0].properties.evidence.pattern);
  assert.ok(pattern.test('2026-10-16'));
  assert.equal(pattern.test('2026-10-16 18:25:21 ~ 18:38:58'), false);
  const carried = api.buildAssistantImageBatch(args(2, { dateContext })).schema.jsonSchema.properties;
  const choices = carried.date_context.anyOf[0].anyOf;
  assert.deepEqual(choices.map(choice => choice.properties.source_image_index.const), [3, 1]);
  assert.equal(choices[1].properties.evidence.const, dateContext.evidence);
  assert.equal(carried.date_dependency.anyOf[0].properties.evidence.const, dateContext.evidence);
});

test('a month quotation requires an explicit absent year and rejects invented year evidence', async () => {
  const request = fixture().buildAssistantImageBatch(args(0));
  const raw = wire([row], { date_context: { year: null, month: 10, source_image_index: 1, evidence: '10月' } });
  assert.equal((await request.schema.validate({ ...raw, date_context: { ...raw.date_context, year: 2026 } })).success, false);
  assert.equal((await request.schema.validate(raw)).success, true);
  const result = request.expandOutput(raw);
  assert.equal(result.date_context.year, null);
  assert.equal(result.date_context.month, 10);
  assert.equal(result.output.drafts[0].transaction_date, '2026-10-03');
  assert.equal(result.output.drafts[0].amount_cents, 1200);
  assert.match(result.output.drafts[0].note, /核对交易年份/);
  assert.equal(raw.date_context.year, undefined, 'derived years never enter provider data');
  assert.equal(raw.drafts[0].note, '');
  for (const patch of [{ year: '2026' }, { year: 999 }, { month: 9 },
    { year: 2025, evidence: '2026年10月' }, { evidence: '昨天' }]) {
    assert.equal((await request.schema.validate({ ...raw, date_context: { ...raw.date_context, ...patch } })).success, false);
  }
});

test('unordered completed batches merge in original screenshot order and deduplicate only an evidenced boundary', () => {
  const api = fixture();
  const first = completed(api, 0, [
    { ...row, description: '首笔', source: source(1, 1, '09:00') },
    { ...row, description: '重叠交易', source: source(1, 2, '10:00') },
  ]);
  const second = completed(api, 1, [
    { ...row, description: '重叠交易', source: source(1, 1, '10:00') },
    { ...row, description: '末笔', source: source(1, 2, '11:00') },
  ]);
  const before = JSON.stringify([second, first]);
  const result = finalize(api, [second, first], 2);
  assert.equal(result.action, 'record');
  assert.deepEqual(Array.from(result.drafts, value => value.description), ['首笔', '重叠交易', '末笔']);
  assert.equal(result.import_summary.removed_duplicates, 1);
  assert.match(result.reply, /确认/);
  assert.equal(new Set(result.drafts.map(value => value.id)).size, 3);
  result.drafts.forEach(value => assert.match(value.id, /^[\da-f]{8}-[\da-f-]{27}$/i));
  assert.equal(JSON.stringify([second, first]), before, 'finalization must preserve saved checkpoints');
});

test('same-image repeated payments and conflicting printed times or transaction IDs are retained', () => {
  const api = fixture();
  const first = completed(api, 0, [row, { ...row, source: source(1, 2) }]);
  const second = completed(api, 1, [{ ...row, source: source(1, 1) }]);
  const repeated = finalize(api, [first, second], 2);
  assert.equal(repeated.drafts.length, 3);
  assert.equal(repeated.import_summary.removed_duplicates, 0);
  for (const right of [source(1, 1, '11:48', 'tx-1'), source(1, 1, '11:47', 'tx-2')]) {
    const result = finalize(api, [completed(api, 0, [{ ...row, source: source(1, 1, '11:47', 'tx-1') }]),
      completed(api, 1, [{ ...row, source: right }])], 2);
    assert.equal(result.drafts.length, 2);
    assert.equal(result.import_summary.removed_duplicates, 0);
  }
});

test('dates from each target survive cross-month finalization without inheriting the previous image month', () => {
  const api = fixture();
  const result = finalize(api, [
    completed(api, 1, [{ ...row, date: '2026-09-30', source: source(1, 1) }]),
    completed(api, 0, [{ ...row, date: '2026-10-01', source: source(1, 1) }]),
  ], 2);
  assert.deepEqual(Array.from(result.drafts, value => value.transaction_date), ['2026-10-01', '2026-09-30']);
  assert.equal(result.import_summary.removed_duplicates, 0);
});

test('zero rows are omitted without losing one-cent payments or corrupting boundary row indexes', () => {
  const api = fixture();
  const result = finalize(api, [completed(api, 0, [
    { ...row, amount_cents: 1, source: source(1, 1) },
    { ...row, amount_cents: 0, source: source(1, 2) },
  ]), completed(api, 1, [
    { ...row, amount_cents: -0, source: source(1, 1) },
    { ...row, amount_cents: 500, description: '午餐店', source: source(1, 2) },
  ])], 2);
  assert.deepEqual(Array.from(result.drafts, value => value.amount_cents), [1, 500]);
  assert.equal(result.import_summary.skipped_zero_amounts, 2);
});

test('safe empty results allow other images to produce drafts and all-empty batches produce chat', () => {
  const api = fixture();
  const mixed = finalize(api, [empty(api, 0), completed(api, 1, [{ ...row, source: source(1, 1) }])], 2);
  assert.equal(mixed.action, 'record');
  assert.equal(mixed.drafts.length, 1);
  const allEmpty = finalize(api, [empty(api, 1), empty(api, 0)], 2);
  assert.equal(allEmpty.action, 'chat');
  assert.equal(allEmpty.drafts.length, 0);
});

test('one clarification blocks a partial financial plan while leaving completed checkpoints reusable', () => {
  const api = fixture();
  const first = completed(api, 0, [row]);
  const saved = JSON.stringify(first);
  const result = finalize(api, [first, empty(api, 1, 'needs_clarification', '请确认这笔转账的实际收支。')], 2);
  assert.equal(result.action, 'chat');
  assert.equal(result.drafts.length, 0);
  assert.match(result.reply, /2/);
  assert.match(result.reply, /转账/);
  assert.equal(JSON.stringify(first), saved);
});

test('excluded fragments keep their original image identity and repeated page observations appear once', () => {
  const api = fixture();
  const fragment = { text: '底部商户 支出 ¥1…', reason: '实际金额被底部导航遮挡' };
  const first = completed(api, 0, [row]);
  const second = completed(api, 1, [{ ...row, description: '另一商户', source: source(1, 1) }]);
  first.coverage.fragments = [fragment, { ...fragment }];
  second.coverage.fragments = [fragment];
  const original = JSON.stringify([first, second]);
  const result = finalize(api, [second, first], 2);
  assert.deepEqual(plain(result.import_summary.excluded_fragments), [{ image_index: 1, ...fragment }, { image_index: 2, ...fragment }]);
  assert.equal(result.import_summary.review_required, true);
  assert.equal(result.import_summary.retained_count, 2);
  assert.equal(JSON.stringify([first, second]), original);
});

test('single-image and all-fragment results expose exclusions without inventing confirmable transactions', () => {
  const api = fixture();
  const fragment = { text: '顶部残行 -…', reason: '实际金额不完整' };
  const single = completed(api, 0, [row]);
  single.coverage.fragments = [fragment];
  const result = finalize(api, [single], 1);
  assert.deepEqual(plain(result.import_summary.excluded_fragments), [{ image_index: 1, ...fragment }]);
  assert.equal(result.import_summary.retained_count, 1);
  const onlyFragments = empty(api, 0);
  onlyFragments.coverage.fragments = [fragment];
  const noDrafts = finalize(api, [onlyFragments], 1);
  assert.equal(noDrafts.action, 'chat');
  assert.equal(noDrafts.drafts.length, 0);
  assert.equal(noDrafts.import_summary.retained_count, 0);
  assert.equal(noDrafts.import_summary.extracted_count, 0);
  assert.deepEqual(plain(noDrafts.import_summary.excluded_fragments), [{ image_index: 1, ...fragment }]);
});

test('description-only conflicts reach the review summary without a model retry or unresolved boundary deduplication', async () => {
  const transit = { ...row, amount_cents: 345, description: '深圳通乘车', date: '2026-11-18' };
  const candidate = wire([
    { ...transit, source: source(1, 1, { start: '15:49:27', end: '16:47:09' }) },
    { ...transit, source: source(1, 2, { start: '13:08:00', end: '14:11:37' }) },
  ]);
  const fragment = { text: '顶部地铁 2026-11-21', reason: '实际金额被遮挡' };
  const evidence = evidenceFixture.fromWire(candidate);
  const observation = { total_rows: 2, rows: evidence.rows.map(row => ({ ...row, description: '地铁' })), fragments: [fragment] };
  const api = fixture(async request => request.schemaName === 'ledger_image_evidence' ? observation : candidate, { realEvidence: true });
  const first = await api.generateAssistantImageBatch(args(), new AbortController().signal);
  assert.equal(api.calls.length, 2);
  const single = finalize(api, [first], 1);
  assert.deepEqual(plain(single.drafts.map(draft => draft.description)), ['深圳通乘车', '深圳通乘车']);
  assert.deepEqual(plain(single.import_summary.warnings), ['第 1 张截图有 2 笔交易描述待核对。']);
  assert.deepEqual(plain(single.import_summary.excluded_fragments), [{ image_index: 1, ...fragment }]);
  assert.equal(single.import_summary.review_required, true);

  const second = completed(api, 1, [{ ...candidate.drafts[1], source: { ...candidate.drafts[1].source, row_index: 1 } }]);
  const third = completed(api, 2, [{ ...candidate.drafts[1], source: { ...candidate.drafts[1].source, row_index: 1 } }]);
  const merged = finalize(api, [first, second, third], 3);
  assert.equal(merged.drafts.length, 3);
  assert.equal(merged.import_summary.removed_duplicates, 1, 'the separately verified boundary still deduplicates');
  assert.ok(merged.import_summary.warnings.some(warning => /疑似重复.*已保留/.test(warning)));
});

test('finalization requires exactly one checkpoint per original image and rejects foreign IDs', () => {
  const api = fixture();
  const first = completed(api, 0, [row]);
  const second = completed(api, 1, [{ ...row, source: source(1, 1) }]);
  for (const checkpoints of [[], [first], [first, first], [first, second, second], [{ ...first, image_index: 3 }, second]]) {
    assert.throws(() => finalize(api, checkpoints, 2));
  }
  for (const field of ['category_id', 'member_id']) {
    const corrupted = plain(first);
    corrupted.output.drafts[0][field] = '00000000-0000-4000-8000-000000000999';
    assert.throws(() => finalize(api, [corrupted, second], 2));
  }
});

test('a clarification never masks financial corruption in another stored checkpoint', () => {
  const api = fixture();
  const first = completed(api, 0, [row]);
  for (const patch of [{ amount_cents: -1 }, { amount_cents: 1.5 }, { transaction_date: '2026-02-30' },
    { description: 'x'.repeat(501) }]) {
    const corrupted = plain(first);
    Object.assign(corrupted.output.drafts[0], patch);
    assert.throws(() => finalize(api, [corrupted, empty(api, 1, 'needs_clarification', '请确认日期。')], 2));
  }
});

test('checkpoint reuse validates its original slot and preserves raw zero rows and provenance for the final merge', () => {
  const api = fixture();
  const checkpoint = completed(api, 2, [
    { ...row, amount_cents: 0, source: source(1, 1) },
    { ...row, amount_cents: 1, source: source(1, 2) },
  ]);
  const validated = api.validateAssistantImageBatchResult(checkpoint, 2, 5, categories, members);
  assert.deepEqual(plain(validated), plain(checkpoint));
  assert.deepEqual(Array.from(validated.output.drafts, value => value.amount_cents), [0, 1]);
  assert.deepEqual(Array.from(validated.output.drafts, value => value.source.row_index), [1, 2]);
  assert.equal('id' in validated.output.drafts[0], false, 'checkpoint validation must not prematurely assign draft IDs');
  for (const [imageIndex, imageCount] of [[0, 5], [3, 5], [2, 2], [2, 6], [-1, 5], [1.5, 5]]) {
    assert.throws(() => api.validateAssistantImageBatchResult(checkpoint, imageIndex, imageCount, categories, members));
  }
  for (const mutate of [
    value => { value.output.drafts[0].source = null; },
    value => { value.output.drafts[1].source.row_index = 3; },
    value => { value.output.drafts[0].source.image_index = 2; },
    value => { value.output.drafts[0].category_id = 'foreign-category'; },
    value => { value.output.drafts[0].member_id = 'foreign-member'; },
    value => { value.date_context = { year: 2026, month: 10, source_image_index: 4, evidence: '2026年10月' }; },
  ]) {
    const corrupted = plain(checkpoint);
    mutate(corrupted);
    assert.throws(() => api.validateAssistantImageBatchResult(corrupted, 2, 5, categories, members));
  }
});

test('all rows reach the review group without a twenty-draft cap', async () => {
  const api = fixture();
  const firstRows = Array.from({ length: 20 }, (_, index) => ({ ...row, description: `交易${index + 1}`, source: source(1, index + 1) }));
  const first = completed(api, 0, firstRows);
  const second = completed(api, 1, [{ ...row, description: '第21笔独立交易', source: source(1, 1) }]);
  assert.equal(finalize(api, [first, second], 2).drafts.length, 21);
  assert.equal(first.output.drafts.length, 20);
  const request = api.buildAssistantImageBatch(args());
  assert.equal((await request.schema.validate(wire([...firstRows, { ...row, source: source(1, 21) }]))).success, true);
});

test('five full batches retain all one hundred raw rows until adjacent overlap produces twenty unique drafts', () => {
  const api = fixture();
  const results = images.map((_, imageIndex) => completed(api, imageIndex, Array.from({ length: 20 }, (_, rowIndex) => ({
    ...row, description: `交易${rowIndex + 1}`, source: source(1, rowIndex + 1),
  }))));
  const plan = finalize(api, results.slice().reverse(), 5);
  assert.equal(plan.drafts.length, 20);
  assert.equal(plan.import_summary.image_count, 5);
  assert.equal(plan.import_summary.extracted_count, 100);
  assert.equal(plan.import_summary.removed_duplicates, 80);
  assert.equal(results.reduce((count, result) => count + result.output.drafts.length, 0), 100);
});

test('batch generation uses a bounded single-image output budget and returns only completed validated output', async () => {
  const api = fixture(async (_request, onPartial, signal) => {
    assert.equal(signal.aborted, false);
    onPartial({ action: 'record', reply: '未验证', drafts: [{ amount_cents: 999999 }] });
    return wire([{ ...row, source: source(1, 1) }]);
  });
  const controller = new AbortController();
  const result = await api.generateAssistantImageBatch(args(2), controller.signal);
  assert.equal(result.image_index, 3);
  assert.equal(result.output.drafts.length, 1);
  assert.equal(result.output.drafts[0].amount_cents, 1200);
  assert.equal(api.calls.length, 1);
  const [request, , signal] = api.calls[0];
  assert.ok(request.timeoutMs > 0 && request.timeoutMs <= 90000);
  assert.equal(request.maxOutputTokens, 5000);
  assert.equal(request.thinking, false);
  assert.equal(signal.aborted, false);
  controller.abort();
  assert.equal(signal.aborted, true);
});

test('cancellation discards even a provider result which arrives after the abort', async () => {
  const controller = new AbortController();
  const cancelled = new Error('Cancelled');
  const api = fixture(async () => {
    controller.abort(cancelled);
    return wire([row]);
  });
  await assert.rejects(api.generateAssistantImageBatch(args(), controller.signal), error => error === cancelled);
});

test('invalid amounts or calendar dates fail before a completed batch can be checkpointed', async () => {
  for (const patch of [{ amount_cents: -1 }, { amount_cents: 1.5 }, { amount_cents: 1000000000000 },
    { date: '2026-02-30' }, { description: 'x'.repeat(501) }]) {
    const api = fixture(async () => wire([{ ...row, ...patch }]));
    await assert.rejects(api.generateAssistantImageBatch(args(), new AbortController().signal));
  }
});

test('an already cancelled batch never starts a provider request', async () => {
  const controller = new AbortController();
  const cancelled = new Error('Cancelled before start');
  controller.abort(cancelled);
  const api = fixture();
  await assert.rejects(api.generateAssistantImageBatch(args(), controller.signal), error => error === cancelled);
  assert.equal(api.calls.length, 0);
});

function streamedObject(raw) {
  return streamedContent(JSON.stringify(raw));
}

function streamedContent(json) {
  const events = [];
  // Real SDK parsing sees fragmented JSON and split UTF-8 bytes, including
  // incomplete provenance/date context; only its validated final object wins.
  for (let offset = 0; offset < json.length; offset += 23) {
    events.push({ choices: [{ delta: { content: json.slice(offset, offset + 23) } }] });
  }
  events.push({ choices: [{ delta: {}, finish_reason: 'stop' }],
    usage: { prompt_tokens: 100, completion_tokens: 80, total_tokens: 180 } });
  const bytes = new TextEncoder().encode(events.map(event => `data: ${JSON.stringify(event)}\r\n\r\n`).join('')
    + 'data: [DONE]\r\n\r\n');
  return new Response(new ReadableStream({ start(controller) {
    for (let offset = 0; offset < bytes.length; offset += 7) controller.enqueue(bytes.slice(offset, offset + 7));
    controller.close();
  } }), { headers: { 'Content-Type': 'text/event-stream' } });
}

test('real Bailian SDK streams the batch schema and expands verified target rows with their date context', async () => {
  const dateContext = { year: 2026, month: 10, source_image_index: 2, evidence: '2026年10月' };
  const api = fixture(async () => streamedObject(wire([{ ...row, member: 1, source: source(1, 1) }],
    { date_context: dateContext, date_dependency: dateContext })), { realSdk: true });
  const result = await api.generateAssistantImageBatch(args(2, { dateContext }), new AbortController().signal);
  assert.equal(result.image_index, 3);
  assert.equal(result.outcome, 'complete');
  assert.deepEqual(plain(result.date_context), dateContext);
  assert.equal(result.output.drafts[0].source.image_index, 3);
  assert.equal(result.output.drafts[0].category_id, categories[0].id);
  assert.equal(result.output.drafts[0].member_id, members[0].id);
  assert.equal(result.output.drafts[0].transaction_date, '2026-10-03');
  assert.equal(api.calls.length, 1);
  const { body, init } = api.calls[0];
  assert.equal(body.stream, true);
  assert.equal(body.enable_thinking, false);
  assert.equal(body.max_completion_tokens, 5000);
  assert.deepEqual(body.response_format, { type: 'json_object' });
  assert.match(body.messages[0].content, /ledger_image_batch/);
  const format = { schema: JSON.parse(body.messages[0].content.split('\nJSON Schema:\n')[1]) };
  assert.ok(format.schema.required.includes('outcome'));
  assert.ok(format.schema.required.includes('date_context'));
  assert.deepEqual(format.schema.properties.outcome.enum, ['complete', 'empty', 'needs_clarification']);
  assert.equal(format.schema.properties.drafts.maxItems, 20);
  const draftFields = format.schema.properties.drafts.items.properties;
  assert.ok(draftFields.category);
  assert.ok(draftFields.member);
  assert.equal(draftFields.category_id, undefined);
  assert.equal(draftFields.member_id, undefined);
  const files = body.messages.flatMap(message => Array.isArray(message.content)
    ? message.content.filter(part => part.type === 'image_url').map(part => part.image_url.url) : []);
  assert.deepEqual(files, [images[2]]);
  assert.equal(init.cache, 'no-store');
  for (const marker of ['batch-sdk-fixture-secret', categories[0].id, members[0].id, 'PRIVATE_OLD_CHAT']) {
    assert.equal(init.body.includes(marker), false);
  }
});

test('real Bailian SDK rejects wrong-image or missing-date-context batch output before returning a checkpoint', async () => {
  const missingContext = wire([{ ...row, source: source(1, 1) }]);
  delete missingContext.date_context;
  for (const invalid of [wire([{ ...row, source: source(2, 1) }]), missingContext]) {
    const api = fixture(async () => streamedObject(invalid), { realSdk: true });
    let checkpointAccepted = false;
    await assert.rejects(api.generateAssistantImageBatch(args(2), new AbortController().signal)
      .then(result => { checkpointAccepted = true; return result; }), error => {
      assert.ok(error instanceof api.AssistantImageBatchError);
      assert.match(error.message, /未通过账单校验/);
      assert.equal(error.message.includes('batch-sdk-fixture-secret'), false);
      return true;
    });
    assert.equal(checkpointAccepted, false);
    assert.equal(api.calls.length, api.ASSISTANT_IMAGE_BATCH_MAX_ATTEMPTS);
  }
});

test('image batches on an arbitrary model retain strict financial and source checks without native Schema support', async () => {
  const env = { BAILIAN_ASSISTANT_MODEL: 'future-vision-model' };
  const raw = wire([{ ...row, source: source(1, 1) }]);
  const api = fixture(async () => streamedObject(raw), { realSdk: true, env });
  const result = await api.generateAssistantImageBatch(args(2), new AbortController().signal);
  assert.equal(result.output.drafts[0].amount_cents, 1200);
  assert.deepEqual(api.calls[0].body.response_format, { type: 'json_object' });
  const instructions = api.calls[0].body.messages[0].content;
  for (const field of ['type', 'amount_cents', 'category', 'member', 'date_context', 'outcome', 'source']) {
    assert.ok(instructions.includes(`"${field}"`));
  }
  assert.equal(api.calls[0].body.enable_thinking, false);
  assert.equal(api.calls.length, 1);
  for (const invalid of [[], wire([{ ...row, source: source(2, 1) }]),
    wire([{ ...row, source: source(1, 1), category: 3 }]),
    wire([{ ...row, source: source(1, 1), amount_cents: -980 }]),
    wire([{ ...row, source: source(1, 1), date: '2026-02-30' }]),
    wire([{ ...row, source: source(1, 1), type: undefined, direction: 'expense' }]),
    wire([{ ...row, source: source(1, 1) }], { command: {} })]) {
    const rejected = fixture(async () => streamedObject(invalid), { realSdk: true, env });
    await assert.rejects(rejected.generateAssistantImageBatch(args(2), new AbortController().signal));
    assert.equal(rejected.calls.length, rejected.ASSISTANT_IMAGE_BATCH_MAX_ATTEMPTS);
  }
});

test('invalid JSON and empty-array responses add retry feedback and yield one validated draft', async () => {
  const responses = [streamedObject([]), streamedContent('{"action":'), streamedObject(wire([row]))];
  const api = fixture(async () => responses.shift(), { realSdk: true, env: { BAILIAN_ASSISTANT_MODEL: 'arbitrary-vision' } });
  const result = await api.generateAssistantImageBatch(args(), new AbortController().signal);
  assert.equal(api.calls.length, 3);
  assert.equal(result.output.drafts.length, 1);
  assert.equal(result.output.drafts[0].amount_cents, 1200);
  const bodies = api.calls.map(call => call.body);
  assert.ok(bodies.every(body => body.model === 'arbitrary-vision'));
  for (const body of bodies.slice(1)) {
    assert.deepEqual(body.messages.slice(0, -1), bodies[0].messages);
    assert.match(JSON.stringify(body.messages.at(-1)), /上次校验失败.*JSON 对象/);
  }
  assert.ok(bodies.every(body => JSON.stringify(body.response_format) === '{"type":"json_object"}'));
  const plan = api.finalizeAssistantImageBatches([result], 1, categories, members);
  assert.equal(plan.drafts.length, 1, 'discarded attempts cannot add duplicate or partial rows to the final review');
});

test('financial validation failures are retried but never carried into the accepted result', async () => {
  const api = fixture(async () => api.calls.length === 1
    ? wire([{ ...row, date: '2026-02-30', amount_cents: 999999 }]) : wire([row]));
  const result = await api.generateAssistantImageBatch(args(), new AbortController().signal);
  assert.equal(api.calls.length, 2);
  assert.match(api.calls[1][0].messages.at(-1).content, /第 1 笔交易的 date.*YYYY-MM-DD/);
  assert.doesNotMatch(api.calls[1][0].messages.at(-1).content, /2026-02-30|999999/);
  const [, log] = api.logs.find(([label]) => label === 'AI image output rejected');
  assert.equal(log.stage, 'extraction');
  assert.equal(log.imageIndex, 1);
  assert.equal(log.field, 'date');
  assert.equal(log.row, 1);
  assert.equal(result.output.drafts.length, 1);
  assert.equal(result.output.drafts[0].transaction_date, row.date);
  assert.equal(result.output.drafts[0].amount_cents, row.amount_cents);
});

test('three invalid outputs exhaust the retry limit without publishing any checkpoint', async () => {
  const api = fixture(async () => streamedObject([]), { realSdk: true });
  await assert.rejects(api.generateAssistantImageBatch(args(), new AbortController().signal), /未通过账单校验/);
  assert.equal(api.calls.length, 3);
  assert.deepEqual(api.logs.filter(([label]) => label === 'AI image output rejected').map(([, log]) => log.retry), [true, true, false]);
});

test('a malformed evidence row retries only the independent observation, with safe field feedback', async () => {
  const original = wire([row]);
  const { rows, fragments, total_rows } = evidenceFixture.fromWire(original);
  const badEvidence = { rows: [{ ...rows[0], transaction_date: 'PRIVATE_INVALID_DATE' }], fragments, total_rows };
  const responses = [original, badEvidence, { rows, fragments, total_rows }];
  const api = fixture(async () => streamedObject(responses.shift()), { realSdk: true, realEvidence: true });
  const result = await api.generateAssistantImageBatch(args(), new AbortController().signal);
  assert.equal(result.output.drafts.length, 1);
  assert.equal(api.calls.length, 3);
  const feedback = JSON.stringify(api.calls[2].body.messages);
  assert.match(feedback, /第 1 笔交易的 transaction_date/);
  assert.doesNotMatch(feedback, /PRIVATE_INVALID_DATE|早餐店/);
  const [, log] = api.logs.find(([label]) => label === 'AI image output rejected');
  assert.equal(log.stage, 'evidence');
  assert.equal(log.field, 'transaction_date');
  assert.equal(log.row, 1);
});

test('comparison feedback identifies the disputed field without giving the next extraction the witness value', async () => {
  const correct = wire([row]);
  const { rows, fragments, total_rows } = evidenceFixture.fromWire(correct);
  const responses = [wire([{ ...row, amount_cents: 45678 }]), { rows, fragments, total_rows }, correct];
  const api = fixture(async () => streamedObject(responses.shift()), { realSdk: true, realEvidence: true });
  const result = await api.generateAssistantImageBatch(args(), new AbortController().signal);
  assert.equal(result.output.drafts[0].amount_cents, row.amount_cents);
  assert.equal(api.calls.length, 3);
  const feedback = JSON.stringify(api.calls[2].body.messages.at(-1));
  assert.match(feedback, /第 1 笔交易的金额两次识别不一致/);
  assert.doesNotMatch(feedback, /45678|1200|早餐店/);
  const [, log] = api.logs.find(([label]) => label === 'AI image output rejected');
  assert.equal(log.stage, 'comparison');
  assert.equal(log.field, 'amount_cents');
});

test('transport, quota, credentials, truncation and empty text do not trigger output retries', async () => {
  for (const response of [
    () => new Response(JSON.stringify({ error: { code: 'rate_limit', message: 'private' } }), { status: 429 }),
    () => new Response(JSON.stringify({ error: { code: 'invalid_output', message: 'private' } }), { status: 429 }),
    () => new Response(JSON.stringify({ error: { code: 'Unauthorized', message: 'private' } }), { status: 401 }),
    () => new Response(JSON.stringify({ error: { code: 'InternalError', message: 'private' } }), { status: 500 }),
    () => { throw new TypeError('network failed'); },
    () => { throw new DOMException('deadline', 'TimeoutError'); },
    () => streamedContent(''),
    () => new Response('data: {"choices":[{"delta":{"content":"{}"},"finish_reason":"length"}]}\n\ndata: [DONE]\n\n',
      { headers: { 'Content-Type': 'text/event-stream' } }),
    () => new Response('data: {"choices":[{"delta":{"content":"{}"},"finish_reason":"stop"}]}\n\n',
      { headers: { 'Content-Type': 'text/event-stream' } }),
  ]) {
    const api = fixture(async () => response(), { realSdk: true });
    await assert.rejects(api.generateAssistantImageBatch(args(), new AbortController().signal));
    assert.equal(api.calls.length, 1);
  }
});

test('cancellation on an invalid response stops retries immediately', async () => {
  const controller = new AbortController();
  const reason = new Error('user cancelled');
  const api = fixture(async () => { controller.abort(reason); return streamedObject([]); }, { realSdk: true });
  await assert.rejects(api.generateAssistantImageBatch(args(), controller.signal), error => error === reason);
  assert.equal(api.calls.length, 1);
});

test('retry attempts share the original ninety-second budget', async () => {
  let elapsed = 0;
  const api = fixture(async () => {
    elapsed += 1000;
    return api.calls.length < 3 ? [] : wire([row]);
  }, { now: () => elapsed });
  await api.generateAssistantImageBatch(args(), new AbortController().signal);
  assert.deepEqual(api.calls.map(call => call[0].timeoutMs), [90000, 89000, 88000]);
  assert.ok(api.calls.every(call => call[2] === api.calls[0][2]));
  // The shared deadline must interrupt a hung retry, and its caller must still
  // be able to cancel all requests. Verify exhaustion without waiting 90s.
  const exhausted = fixture(async () => { elapsed += 90000; return streamedObject([]); }, { realSdk: true, now: () => elapsed });
  await assert.rejects(exhausted.generateAssistantImageBatch(args(), new AbortController().signal), error => error.code === 'timeout');
  assert.equal(exhausted.calls.length, 1);
});

test('a valid clarification is terminal and never retried as a format error', async () => {
  const api = fixture(async () => streamedObject(wire([], { action: 'chat', outcome: 'needs_clarification', reply: '请补充日期' })), { realSdk: true });
  const result = await api.generateAssistantImageBatch(args(), new AbortController().signal);
  assert.equal(result.outcome, 'needs_clarification');
  assert.equal(api.calls.length, 1);
});

test('date dependency evidence is required on new output and cannot cite a current, future or unseen image', async () => {
  const api = fixture();
  const dateContext = { year: 2026, month: 10, source_image_index: 1, evidence: '2026年10月' };
  const request = api.buildAssistantImageBatch(args(2, { dateContext }));
  const raw = wire([{ ...row, source: source(1, 1) }]);
  for (const dependency of [undefined, {}, { ...dateContext, source_image_index: 3 },
    { ...dateContext, source_image_index: 4 }, { ...dateContext, evidence: '今天' },
    { ...dateContext, source_image_index: 1, month: 9, evidence: '2026年9月' }]) {
    assert.equal((await request.schema.validate({ ...raw, date_dependency: reference(dependency) })).success, false);
  }
  assert.equal((await request.schema.validate({ ...raw, date_context: dateContext, date_dependency: null })).success, false,
    'a forwarded preceding context cannot claim independence');
  const result = request.expandOutput({ ...raw, date_context: reference(dateContext), date_dependency: reference(dateContext) });
  assert.deepEqual(plain(result.date_dependency), dateContext);
  const corrupted = { ...result, date_dependency: { ...dateContext, source_image_index: 3 } };
  assert.throws(() => api.validateAssistantImageBatchResult(corrupted, 2, 5, categories, members));
});

test('cache refresh requires actual preceding date dependency and a changed basis, including mixed-month targets', () => {
  const api = fixture();
  const oldContext = { year: 2026, month: 10, source_image_index: 1, evidence: '2026年10月' };
  const newContext = { year: 2026, month: 9, source_image_index: 1, evidence: '2026年9月' };
  const request = api.buildAssistantImageBatch(args(1, { dateContext: oldContext }));
  const raw = wire([{ ...row, source: source(1, 1) }], { date_context: oldContext, date_dependency: oldContext });
  const dependent = request.expandOutput(raw);
  assert.equal(api.assistantImageBatchNeedsDateRefresh(dependent, oldContext, plain(oldContext)), false);
  assert.equal(api.assistantImageBatchNeedsDateRefresh(dependent, null, plain(oldContext)), false,
    'recovered previous recognition with the same visual date basis preserves a successful target');
  assert.equal(api.assistantImageBatchNeedsDateRefresh(dependent, oldContext, newContext), true);
  assert.equal(api.assistantImageBatchNeedsDateRefresh(dependent, oldContext, null), true);
  const mixed = request.expandOutput({ ...raw,
    date_context: { source_image_index: 2, evidence: '2026年11月' },
    drafts: wire([raw.drafts[0], { ...row, date: '2026-11-01', source: source(1, 2) }]).drafts });
  assert.equal(api.assistantImageBatchNeedsDateRefresh(mixed, oldContext, newContext), true,
    'an own header at the end does not erase dependency of earlier rows');
  const independent = request.expandOutput(wire([{ ...row, source: source(1, 1) }]));
  assert.equal(api.assistantImageBatchNeedsDateRefresh(independent, oldContext, newContext), false);
  const legacy = { ...dependent }; delete legacy.date_dependency;
  assert.throws(() => api.validateAssistantImageBatchResult(legacy, 1, 5, categories, members));
});

test('a complete target batch can include unknown transfer purpose and refund category without asking for clarification', () => {
  const f=fixture();
  const request=f.buildAssistantImageBatch({input:{...input,images:[images[0]]},categories,members,imageIndex:0});
  const data=[['income',10000,'转账-来自测试成员'],['expense',30000,'转账-转给测试成员'],['income',14,'测试商户-退...']];
  const raw={action:'record',reply:'请核对草稿。',outcome:'complete',date_dependency:null,date_context:{source_image_index:1,evidence:'2026年10月'},drafts:data.map(([type,amount_cents,description],i)=>({type,amount_cents,category:null,member:null,date:'2026-10-08',description,payment_method:null,note:'具体用途和分类待核对',source:{image_index:1,row_index:i+1,time:{start:'14:15',end:null},transaction_id:null,kind:'statement'}}))};
  const expanded=request.expandOutput(raw);
  const checked=f.validateAssistantImageBatchResult(evidenceFixture.attest(expanded),0,1,categories,members);
  assert.equal(checked.outcome,'complete');assert.equal(checked.output.drafts.length,3);
  const final=f.finalizeAssistantImageBatches([checked],1,categories,members);
  assert.equal(final.action,'record');assert.equal(final.drafts.length,3);
  assert.ok(final.drafts.every(d=>d.category_id===null&&d.member_id===null));
});

test('one long screenshot is automatically read as 20/20/7 and preserves every row until review', async () => {
  const starts = [], checkpoints = [];
  const api = fixture(async settings => {
    const start = Number(settings.messages[0].content.match(/本页仅输出图内第(\d+)至/)[1]); starts.push(start);
    return wire(Array.from({ length: Math.min(20, 48 - start) }, (_, i) => ({ ...row,
      amount_cents: start + i, description: `交易${start + i}`, source: source(1, start + i) })), { total_rows: 47 });
  });
  const result = await api.generateAssistantImageBatch(args(0, { onPage: pages => checkpoints.push(pages) }), new AbortController().signal);
  assert.deepEqual(starts, [1,21,41]);
  assert.equal(result.total_rows,47); assert.equal(result.output.drafts.length,47);
  assert.deepEqual(Array.from(result.output.drafts,d => d.source.row_index), Array.from({length:47},(_,i)=>i+1));
  const plan = finalize(api,[result],1); assert.equal(plan.drafts.length,47);
  assert.equal(checkpoints.at(-1).length,3);
});

test('a failed second screenshot page resumes its first twenty validated rows without re-extraction', async () => {
  let cached, fail = true; const starts=[];
  const api=fixture(async settings => {
    const start=Number(settings.messages[0].content.match(/本页仅输出图内第(\d+)至/)[1]); starts.push(start);
    if(start===21 && fail) throw new Error('interrupted');
    return wire(Array.from({length:Math.min(20,26-start)},(_,i)=>({...row,description:`交易${start+i}`,source:source(1,start+i)})),{total_rows:25});
  });
  await assert.rejects(api.generateAssistantImageBatch(args(0,{onPage:pages=>{cached=pages;}}),new AbortController().signal),/interrupted/);
  assert.equal(cached.length,1); fail=false;
  const result=await api.generateAssistantImageBatch(args(0,{pages:cached}),new AbortController().signal);
  assert.deepEqual(starts,[1,21,21]); assert.equal(result.output.drafts.length,25);
});

test('a description conflict cannot pass if a later page makes the transaction ambiguous', async () => {
  const firstRows = Array.from({ length: 20 }, (_, index) => ({ ...row, amount_cents: 1200 + index, source: source(1, index + 1) }));
  const first = wire(firstRows, { total_rows: 21 });
  const last = wire([{ ...row, source: source(1, 21) }], { total_rows: 21 });
  let candidate;
  const api = fixture(async request => {
    if (request.schemaName === 'ledger_image_batch') {
      candidate = request.messages[0].content.includes('本页仅输出图内第21至') ? last : first;
      return candidate;
    }
    const { rows, total_rows } = evidenceFixture.fromWire(candidate);
    if (candidate === first) rows[0].description = '类别标题';
    return { total_rows, rows, fragments: [] };
  }, { realEvidence: true });
  const savedPageCounts = [];
  await assert.rejects(api.generateAssistantImageBatch(args(0, {
    onPage: pages => savedPageCounts.push(pages.length),
  }), new AbortController().signal), /第 1 笔.*无法逐笔对应/);
  assert.deepEqual(savedPageCounts, [1, 2, 0], 'clear the combined invalid cache so the disputed page can be read again');
});

test('a missing later row, repeated cursor or changed screenshot total cannot publish a partial group', async () => {
  for(const invalid of ['gap','total','short']) {
    const api=fixture(async settings=> {
      const start=Number(settings.messages[0].content.match(/本页仅输出图内第(\d+)至/)[1]);
      const drafts=Array.from({length:start===1?20:3},(_,i)=>({...row,description:`交易${start+i}`,source:source(1,start+i)}));
      if(start===21) { if(invalid==='gap') drafts[0].source.row_index=22; if(invalid==='short') drafts.pop(); }
      return wire(drafts,{total_rows:start===21&&invalid==='total'?24:23});
    });
    await assert.rejects(api.generateAssistantImageBatch(args(),new AbortController().signal));
  }
});

test('blind original-image evidence catches a self-consistent omitted row before checkpointing through the real SDK', async () => {
  const complete = [row, { ...row, amount_cents: 155, description: '另一商户', source: source(1, 2, { start: '18:30:14', end: '18:48:22' }) }];
  // These facts are independently scripted; they do not derive from the
  // preceding provider reply, which deliberately omits the second occurrence.
  const observation = { total_rows: 2, rows: [
    { description: '早餐店', type: 'expense', amount_cents: 1200, transaction_date: '2026-10-03', time: { start: '11:47', end: null } },
    { description: '另一商户', type: 'expense', amount_cents: 155, transaction_date: '2026-10-03', time: { start: '18:30:14', end: '18:48:22' } },
  ], fragments: [] };
  let candidates = 0;
  const api = fixture(async call => {
    if (call.body.messages[0].content.includes('ledger_image_evidence')) return streamedObject(observation);
    candidates++;
    return streamedObject(wire(candidates === 1 ? [{ ...row, note: 'PRIVATE_CANDIDATE_NOTE' }] : complete));
  }, { realSdk: true, realEvidence: true, env: { BAILIAN_ASSISTANT_MODEL: 'independent-vision-model' } });
  const checkpoints = [];
  const dateContext = { source_image_index: 1, evidence: '2026年10月', year: 2026, month: 10 };
  const result = await api.generateAssistantImageBatch(args(2, { dateContext, onPage: pages => checkpoints.push(pages) }), new AbortController().signal);
  assert.equal(api.calls.length, 3, 'one candidate, one blind observation, one existing bounded retry');
  assert.equal(checkpoints.length, 1);
  assert.equal(checkpoints[0][0].output.drafts.length, 2, 'an omitted row must never enter reusable progress');
  assert.deepEqual(plain(result.coverage.rows), observation.rows);
  const audit = api.calls[1].body;
  assert.equal(audit.vl_high_resolution_images, true);
  assert.equal(audit.model, 'independent-vision-model');
  const auditText = JSON.stringify(audit.messages);
  for (const privateValue of ['PRIVATE_CANDIDATE_NOTE', row.description, categories[0].name, categories[0].id, members[0].name]) {
    assert.equal(auditText.includes(privateValue), false, 'the observation must not echo candidate facts or classification context');
  }
  assert.ok(auditText.includes(input.message));
  assert.ok(auditText.includes('2026年10月'));
  const pixels = audit.messages.flatMap(message => Array.isArray(message.content) ? message.content.filter(part => part.type === 'image_url').map(part => part.image_url.url) : []);
  assert.deepEqual(pixels, [images[2]]);
  const retryText = JSON.stringify(api.calls[2].body.messages.at(-1));
  assert.match(retryText, /交易笔数或范围不一致/);
  assert.doesNotMatch(retryText, /另一商户|18:30:14/, 'retry rereads the image without copying the observation');
  const missingProof = structuredClone(result); delete missingProof.coverage;
  const wrongProof = structuredClone(result); wrongProof.coverage.rows[1].amount_cents--;
  for (const corrupt of [missingProof, wrongProof]) {
    assert.throws(() => api.validateAssistantImageBatchResult(corrupt, 2, 5, categories, members));
    await assert.rejects(api.generateAssistantImageBatch(args(2, { pages: [corrupt] }), new AbortController().signal));
  }
  assert.equal(api.calls.length, 3, 'corrupt saved evidence cannot be silently repaired or reused');
});

test('persistent coverage disagreement fails within the original attempt budget and cannot publish progress', async () => {
  const observation = { total_rows: 2, rows: [
    { description: '早餐店', type: 'expense', amount_cents: 1200, transaction_date: '2026-10-03', time: { start: '11:47', end: null } },
    { description: '另一商户', type: 'expense', amount_cents: 155, transaction_date: '2026-10-03', time: null },
  ], fragments: [] };
  for (const candidate of [wire([row]), wire([], { action: 'chat', outcome: 'empty' })]) {
    const api = fixture(async request => request.schemaName === 'ledger_image_evidence' ? observation : candidate, { realEvidence: true });
    let checkpoints = 0;
    await assert.rejects(api.generateAssistantImageBatch(args(0, { onPage: () => { checkpoints++; } }), new AbortController().signal), /交易笔数或范围不一致/);
    assert.equal(api.calls.filter(([request]) => request.schemaName === 'ledger_image_batch').length, api.ASSISTANT_IMAGE_BATCH_MAX_ATTEMPTS);
    assert.equal(api.calls.filter(([request]) => request.schemaName === 'ledger_image_evidence').length, 1);
    assert.equal(checkpoints, 0);
  }
});
