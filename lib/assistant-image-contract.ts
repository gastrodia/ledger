import { z } from "zod";

const clock = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/);

// Preserve printed precision and both bounds. A smaller end clock may cross
// midnight; a clock alone does not authorize inventing an end date.
export const assistantImageTimeSchema = z.object({
  start: clock,
  end: clock.nullable(),
}).strict();

export const assistantImageSourceSchema = z.object({
  image_index: z.number().int().positive(),
  row_index: z.number().int().positive(),
  time: assistantImageTimeSchema.nullable(),
  transaction_id: z.string().min(1).max(120).refine(value => Boolean(value.trim())).nullable(),
  kind: z.enum(["statement", "receipt", "unknown"]).optional(),
}).strict();

export type AssistantImageSource = z.infer<typeof assistantImageSourceSchema>;

// Both visual reads must identify the same printed field. Concatenating UI
// category/status labels makes an unchanged merchant vary across screenshots.
export const ASSISTANT_IMAGE_DESCRIPTION_RULE = "description逐字提取交易主体（商户、收付款对象、商品或用途）的原文字段；存在独立主体字段时，不拼接界面类别标题、支付状态、日期、金额或优惠说明。没有独立主体字段时使用交易标题原文。截断描述只保留可见部分，不补猜，不按分类结果改写。";

export const assistantImageEvidenceRowSchema = z.object({
  description: z.string().max(500),
  type: z.enum(["income", "expense"]),
  amount_cents: z.number().int().nonnegative(),
  transaction_date: z.iso.date(),
  time: assistantImageTimeSchema.nullable(),
}).strict();

export const assistantImageEvidenceSchema = z.object({
  start_row: z.number().int().positive(),
  total_rows: z.number().int().nonnegative(),
  rows: z.array(assistantImageEvidenceRowSchema),
  fragments: z.array(z.object({ text: z.string().max(2000), reason: z.string().max(1000) }).strict()),
}).strict();
export type AssistantImageEvidence = z.infer<typeof assistantImageEvidenceSchema>;

export class AssistantImageOutputError extends Error {
  constructor(public field: string, public rule: string, public row?: number) {
    super(`${row === undefined ? "" : `第 ${row} 笔交易的 `}${field}${rule}。`);
  }
}

export function imageSchemaError(error: z.ZodError, startRow: number, scope?: string): AssistantImageOutputError {
  const issue = error.issues[0];
  const [collection, index, ...fields] = issue.path;
  // A path comes from the schema. Never include received values or unknown keys.
  if ((collection === "rows" || collection === "drafts") && typeof index === "number") {
    return new AssistantImageOutputError(fields.join(".") || "交易对象", `不符合字段约束（${issue.code}）`, startRow + index);
  }
  const field = scope ? [scope, ...issue.path] : issue.path;
  return new AssistantImageOutputError(field.join(".") || "输出结构", `不符合字段约束（${issue.code}）`);
}

export class AssistantImageEvidenceError extends AssistantImageOutputError {
  constructor(message: string, field: string, row?: number) {
    super(field, "两次识别不一致", row);
    this.message = message;
  }
}

type ImageEvidenceDraft = {
  description: string; type: string; amount_cents: number; transaction_date: string; source?: { time: AssistantImageSource["time"] } | null;
};

export function assistantImageDescriptionsToReview<Draft extends ImageEvidenceDraft>(evidence: AssistantImageEvidence, drafts: readonly Draft[]): Draft[] {
  return drafts.filter((draft, index) => draft.amount_cents !== 0 && draft.description !== evidence.rows[index].description);
}

/** Evidence comes from a separate image observation, not from the draft's own
 * count. Preserve occurrence order and precision; never repair or append rows.
 */
export function validateAssistantImageEvidence(raw: unknown, drafts: readonly ImageEvidenceDraft[], startRow: number, totalRows: number): AssistantImageEvidence {
  const evidence = assistantImageEvidenceSchema.parse(raw);
  if (evidence.start_row !== startRow || evidence.total_rows !== totalRows || evidence.rows.length !== drafts.length) {
    throw new AssistantImageEvidenceError("两次识别的交易笔数或范围不一致，请重试。", "total_rows");
  }

  const fields = [["收支方向", "type"], ["金额", "amount_cents"], ["日期", "date"], ["开始时间", "source.time.start"], ["结束时间", "source.time.end"]];
  const facts = (row: Pick<ImageEvidenceDraft, "type" | "amount_cents" | "transaction_date">, time: AssistantImageSource["time"]) =>
    [row.type, row.amount_cents, row.transaction_date, time?.start ?? null, time?.end ?? null];
  const observations = evidence.rows.map(row => facts(row, row.time));
  const counts = new Map<string, number>();
  for (const observation of observations) {
    const key = JSON.stringify(observation);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const descriptionsToReview = new Set(assistantImageDescriptionsToReview(evidence, drafts));
  for (const [index, draft] of drafts.entries()) {
    const observed = observations[index];
    const proposed = facts(draft, draft.source?.time ?? null);
    const mismatch = observed.findIndex((value, field) => value !== proposed[field]);
    if (mismatch !== -1) {
      const [label, field] = fields[mismatch];
      throw new AssistantImageEvidenceError(`第 ${startRow + index} 笔交易的${label}两次识别不一致，请重试。`, field, startRow + index);
    }
    if (descriptionsToReview.has(draft) && counts.get(JSON.stringify(observed))! > 1) {
      throw new AssistantImageEvidenceError(`第 ${startRow + index} 笔存在收支方向、金额、日期和时间相同的账目，且描述有分歧，无法逐笔对应。请核对原图后重试。`, "description", startRow + index);
    }
  }

  return evidence;
}

/** Parse one printed calendar expression, never a model-authored year/month.
 * Only a complete date, year/month or month/day/month quotation is evidence.
 */
export function assistantImageDateParts(evidence: string): { year: number | null; month: number } | null {
  const numeric = evidence.match(/^(\d{4})([-/.])(\d{1,2})(?:\2(\d{1,2}))?$/);
  const chinese = evidence.match(/^(?:(\d{4})年)?(\d{1,2})月(?:(\d{1,2})日)?$/);
  const monthDay = evidence.match(/^(\d{1,2})[-/.](\d{1,2})$/);
  const year = numeric ? Number(numeric[1]) : chinese?.[1] ? Number(chinese[1]) : null;
  const month = numeric ? Number(numeric[3]) : chinese ? Number(chinese[2]) : monthDay ? Number(monthDay[1]) : 0;
  const day = numeric ? Number(numeric[4] ?? 1) : chinese ? Number(chinese[3] ?? 1) : monthDay ? Number(monthDay[2]) : 1;
  if ((year !== null && (year < 1000 || year > 9999)) || month < 1 || month > 12 || day < 1) return null;
  const date = new Date(Date.UTC(year ?? 2000, month - 1, day));
  if (date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null;
  return { year, month };
}

export const assistantImageDateEvidenceSchema = z.object({
  source_image_index: z.number().int().positive(),
  evidence: z.string().max(120)
    .regex(/^(?:\d{4}([-/.])\d{1,2}(?:\1\d{1,2})?|(?:\d{4}年)?\d{1,2}月(?:\d{1,2}日)?|\d{1,2}[-/.]\d{1,2})$/)
    .refine(value => assistantImageDateParts(value) !== null)
    .describe("逐字引用一个可见日期表达式：YYYY-MM-DD、YYYY年M月D日、YYYY-MM、YYYY年M月、M月D日、M/D或M月。优先完整日期；不拼接标题与行日期，不附加时间、说明或推测。"),
}).strict();

export type AssistantImageDateContext = z.infer<typeof assistantImageDateEvidenceSchema> & { year: number | null; month: number };

export function readAssistantImageDateEvidence(raw: unknown, imageCount: number): AssistantImageDateContext | null {
  if (raw === null) return null;
  const evidence = assistantImageDateEvidenceSchema.extend({ source_image_index: z.number().int().min(1).max(imageCount) }).parse(raw);
  return { ...evidence, ...assistantImageDateParts(evidence.evidence)! };
}

/** Checkpoints contain derived parts as well as the original quotation. Check
 * them against that quotation again rather than trusting persisted metadata.
 */
export function readAssistantImageDateContext(raw: unknown, imageCount: number): AssistantImageDateContext | null {
  if (raw === null) return null;
  const stored = assistantImageDateEvidenceSchema.extend({
    source_image_index: z.number().int().min(1).max(imageCount),
    year: z.number().int().nullable(), month: z.number().int(),
  }).parse(raw);
  const parts = assistantImageDateParts(stored.evidence)!;
  if (stored.year !== parts.year || stored.month !== parts.month) throw new Error("截图日期证据与年月不一致。");
  return stored;
}
