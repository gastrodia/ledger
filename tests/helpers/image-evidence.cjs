// Synthetic observations for domain tests; independent provider behavior is exercised separately.
exports.fromWire = (wire, page = { start: 1 }) => ({
  start_row: page.start,
  total_rows: wire.total_rows ?? wire.drafts.length,
  rows: wire.drafts.map(draft => ({ description: draft.description, type: draft.type, amount_cents: draft.amount_cents,
    transaction_date: draft.date ?? draft.transaction_date, time: draft.source?.time ?? null })),
  fragments: [],
});
exports.attest = result => ({ ...result, coverage: exports.fromWire({ ...result, drafts: result.output.drafts }) });
exports.responseWire = async response => {
  const text = await response.clone().text();
  try {
    const content = text.startsWith('data:') ? text.split('\n').filter(line => line.startsWith('data:') && !line.includes('[DONE]'))
      .map(line => { try { return JSON.parse(line.slice(5)); } catch { return {}; } })
      .map(chunk => chunk.choices?.[0]?.delta?.content ?? '').join('') : JSON.parse(text).choices?.[0]?.message?.content;
    return JSON.parse(content);
  } catch { return undefined; }
};
