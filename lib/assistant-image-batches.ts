import { randomUUID } from "node:crypto";
import { jsonSchema, type ModelMessage, type UserContent } from "ai";
import { z } from "zod";
import { AssistantImageEvidenceError, AssistantImageOutputError, assistantImageDescriptionsToReview, assistantImageSourceSchema, assistantImageDateEvidenceSchema, imageSchemaError, readAssistantImageDateEvidence, readAssistantImageDateContext, validateAssistantImageEvidence, type AssistantImageEvidence, type AssistantImageDateContext } from "@/lib/assistant-image-contract";
export type { AssistantImageDateContext } from "@/lib/assistant-image-contract";
import { ASSISTANT_RECORD_BATCH_SIZE, AssistantDraftValidationError, validatePlan, type AssistantCategory, type AssistantMember, type AssistantPlan } from "@/lib/assistant";
import type { AssistantGenerationInput } from "@/lib/assistant-generation";
import { MAX_ASSISTANT_IMAGES } from "@/lib/assistant-images";
import { assistantImageImportReply, mergeAssistantImageImport } from "@/lib/assistant-image-import";
import { buildAssistantImageRecognition } from "@/lib/assistant-image-recognition";
import type { AssistantModelOutput } from "@/lib/assistant-output";
import { BAILIAN_ASSISTANT_MODEL, BailianError, bailianObjectStream } from "@/lib/bailian";
import { AssistantBatchYield } from "@/lib/assistant-batch-control";
import { generateAssistantImageEvidence } from "@/lib/assistant-image-evidence";

// Changes to the extraction contract, provenance mapping or merge rules require a
// new version so a resumed task cannot mix incompatible recognition results.
export const ASSISTANT_IMAGE_BATCH_VERSION = "target-image-v11";
export const ASSISTANT_IMAGE_BATCH_TIMEOUT_MS = 90_000;
export const ASSISTANT_IMAGE_BATCH_MAX_ATTEMPTS = 3;
export class AssistantImageBatchError extends Error {}
export type AssistantImageBatchOutcome = "complete" | "empty" | "needs_clarification";
export type AssistantImageBatchResult = {
  image_index: number;
  outcome: AssistantImageBatchOutcome;
  date_context: AssistantImageDateContext | null;
  // Null certifies that neither rows nor outgoing context use preceding dates.
  date_dependency: AssistantImageDateContext | null;
  output: AssistantModelOutput;
  total_rows?: number;
  coverage?: AssistantImageEvidence;
};
export type AssistantImageBatchInput = {
  input: Pick<AssistantGenerationInput, "today" | "message" | "images">;
  categories: readonly AssistantCategory[];
  members: readonly AssistantMember[];
  /** Zero-based position in the original upload, never completion order. */
  imageIndex: number;
  dateContext?: AssistantImageDateContext | null;
  telemetryId?: string;
  page?: { start: number; total: number | null };
  pages?: AssistantImageBatchResult[];
  onPage?: (pages: AssistantImageBatchResult[]) => Promise<void> | void;
  maxPages?: number;
};

const INVALID_BATCH = "AI 返回的截图分批识别结果不完整或来源不一致，请重试该张截图。";
const INVALID_RECOGNITION = "AI 识别结果未通过账单校验。";
const outcomeValues = ["complete", "empty", "needs_clarification"] as const;
const isObject = (value: unknown): value is Record<string, unknown> => Boolean(value && typeof value === "object" && !Array.isArray(value));

function checkSource(source: unknown, imageIndex: number, rowIndex: number) {
  const result = assistantImageSourceSchema.safeParse(source);
  if (!result.success || result.data.image_index !== imageIndex || result.data.row_index !== rowIndex) {
    throw new AssistantImageOutputError("source", `必须填写来源，image_index 为 ${imageIndex}，row_index 为 ${rowIndex}`, rowIndex);
  }
}

function checkOutcome(outcome: unknown, output: AssistantModelOutput) {
  if (!outcomeValues.includes(outcome as AssistantImageBatchOutcome)
    || (outcome === "complete" ? output.action !== "record" || !output.drafts.length : output.action !== "chat" || Boolean(output.drafts.length))) {
    throw new AssistantImageOutputError("outcome", "必须与 action 和 drafts 一致");
  }
}

const parseDateContext = readAssistantImageDateContext;
const dateReference = (context: AssistantImageDateContext | null) => context && ({ source_image_index: context.source_image_index, evidence: context.evidence });

export function sameAssistantImageDateContext(a: AssistantImageDateContext | null | undefined,
  b: AssistantImageDateContext | null | undefined) {
  return a === b || !!a && !!b && a.year === b.year && a.month === b.month
    && a.source_image_index === b.source_image_index && a.evidence === b.evidence;
}

export function assistantImageBatchNeedsDateRefresh(result: AssistantImageBatchResult,
  previousInput: AssistantImageDateContext | null | undefined, currentInput: AssistantImageDateContext | null) {
  if (result.date_dependency === null || sameAssistantImageDateContext(previousInput, currentInput)) return false;
  return !sameAssistantImageDateContext(result.date_dependency, currentInput);
}

function checkDateDependency(dependency: AssistantImageDateContext | null, context: AssistantImageDateContext | null,
  imageIndex: number, outcome: AssistantImageBatchOutcome) {
  if (dependency && (dependency.source_image_index >= imageIndex || outcome === "needs_clarification")) {
    throw new AssistantImageOutputError("date_dependency", "只能引用已提供的前图证据，needs_clarification 时填 null");
  }
  if (context && context.source_image_index < imageIndex && !sameAssistantImageDateContext(dependency, context)) {
    throw new AssistantImageOutputError("date_dependency", "必须与 date_context 所用的前图证据一致");
  }
}

/** Isolate target pixels from preceding transactions. Cross-image dates can
 * use only validated quotations, whose original image identity is retained. */
export function buildAssistantImageBatch({ input, categories, members, imageIndex, dateContext = null, page }: AssistantImageBatchInput) {
  if (!input.images.length || input.images.length > MAX_ASSISTANT_IMAGES || !Number.isInteger(imageIndex)
    || imageIndex < 0 || imageIndex >= input.images.length) throw new Error("截图数量或编号无效，请重新选择。");
  const images = [input.images[imageIndex]];
  const targetLocalIndex = images.length;
  const carriedContext = parseDateContext(dateContext, input.images.length);
  if (carriedContext && carriedContext.source_image_index >= imageIndex + 1) throw new Error(INVALID_BATCH);
  const recognition = buildAssistantImageRecognition({ ...input, images, categories, members });
  const rules = `本次按目标图片分批识别：原始共${input.images.length}张，唯一目标是原始第${imageIndex + 1}张、本批第${targetLocalIndex}张。本批只提供唯一目标图，前图仅通过已完成的日期证据引用传递。只输出目标图全部必要信息完整可见的非零交易，包括与前图重叠的行，不自行去重。source.image_index固定为本批编号${targetLocalIndex}，row_index按本批要求的完整交易顺序连续编号，不能缺失来源。系统会分页读取全部交易，不要求用户拆图。
日期逐行优先使用本行完整日期，然后使用适用的可见标题，最后才使用具有可靠连续证据的已完成前图引用。目标图明确日期优先，不能用today猜月份；年份缺失可据today合理确定时由系统提示核对，不能确定则needs_clarification。
date_context与date_dependency共用{source_image_index,evidence}契约，source_image_index使用原始上传编号。evidence只逐字引用一个包含月份的日期表达式，不附时间、不拼接多个片段、不添加说明；程序从原文解析年月，模型不输出year/month。date_context引用适用于目标图末尾的日期依据：末尾交易有完整日期时引用其完整日期，没有时才用仍适用的标题或前图引用；没有任何适用依据时为null。引用前图时必须有可靠连续证据，已完成引用的两个字段必须原样保留。
date_dependency必填：若任何交易日期或date_context使用了已完成前图引用，填该原始证据；全部日期依据来自目标图则null。不能把前图来源改写成目标图编号，末尾新日期不消除前面行的日期依赖。needs_clarification时两个日期引用均为null。
已完成前图的日期标题引用：${JSON.stringify(dateReference(carriedContext))}
outcome必填：complete为本批所需完整交易，action=record；empty仅表示没有完整非零交易，action=chat、drafts=[]；needs_clarification仅用于必要金额、日期、币种、方向或请求含义无法确定，action=chat、drafts=[]。分类、成员、用途未知不阻塞明确的资金事实。边缘残行的必要数字被遮挡或截断时不补猜，不把残缺数字当成完整金额；不根据相邻行、优惠或汇总倒推它。完整交易内部的必要事实不清时澄清，不把部分结果冒充全部。`;
  const content: UserContent = [
    { type: "text", text: input.message },
    { type: "text", text: `唯一识别目标：原始第${imageIndex + 1}张，本批第1张。仅输出本图交易，source.image_index=1。` },
    { type: "file", mediaType: images[0].slice(5, images[0].indexOf(";")), data: images[0] },
  ];
  const messages: ModelMessage[] = [
    { role: "system", content: `${recognition.messages[0].content}\n${rules}\n${page ? `系统内部页：先数出唯一目标图全部非零、必要信息完整的交易总行数total_rows（包括与前图重叠的交易），不能把本页行数当作总数。${page.total === null ? "首次读取，准确统计全部行。" : `已核定总数${page.total}，必须保持一致。`}本页仅输出图内第${page.start}至${page.start + ASSISTANT_RECORD_BATCH_SIZE - 1}条（不足时输出剩余全部），source.row_index按完整交易的连续顺序从${page.start}开始，不能把未输出的边缘残行算入编号。complete表示本页完整，不表示后续页已经输出。每次同时核对全图末尾适用的日期证据和全图是否使用前图日期依据。必要信息不完整时needs_clarification，不输出部分可确认结果。\n` : ""}字段使用schema原名，不使用别名；单个时刻和时间段共用source.time={start,end}。完整日期只引用日期部分，不缩写成年月标题；缺年份的证据由系统追加核对提示，模型note不重复生成。` },
    { role: "user", content },
  ];
  const expandOutput = (raw: unknown): AssistantImageBatchResult => {
    const value = Array.isArray(raw) && raw.length === 1 ? raw[0] : raw;
    if (!isObject(value)) throw new AssistantImageOutputError("输出结构", "必须是账单识别 JSON 对象");
    const { outcome, date_context, date_dependency, total_rows, ...wire } = value;
    const startRow = page?.start ?? 1;
    const output = recognition.expandOutput(wire, startRow);
    checkOutcome(outcome, output);
    const readDate = (value: unknown, field: string) => {
      try { return readAssistantImageDateEvidence(value, input.images.length); }
      catch (error) {
        if (error instanceof z.ZodError) throw imageSchemaError(error, startRow, field);
        throw error;
      }
    };
    const context = readDate(date_context, "date_context");
    const dependency = readDate(date_dependency, "date_dependency");
    checkDateDependency(dependency, context, imageIndex + 1, outcome as AssistantImageBatchOutcome);
    if (dependency && !sameAssistantImageDateContext(dependency, carriedContext)) throw new AssistantImageOutputError("date_dependency", "必须原样引用已提供的前图证据");
    if (outcome === "needs_clarification" && context) throw new AssistantImageOutputError("date_context", "在 needs_clarification 时必须为 null");
    if (context && context.source_image_index !== imageIndex + 1 && !sameAssistantImageDateContext(context, carriedContext)) {
      throw new AssistantImageOutputError("date_context", "必须引用本图原文或已提供的前图证据");
    }
    output.drafts.forEach((draft, index) => {
      // Unlike an all-images call, missing provenance here could mean a context
      // row. Reject the entire target result; never filter or silently relabel it.
      checkSource(draft.source, targetLocalIndex, (page?.start ?? 1) + index);
      if (context?.year === null) {
        draft.note = ["截图标题未显示年份，请核对交易年份。", draft.note].filter(Boolean).join("；");
      }
    });
    if (page) {
      if (!Number.isSafeInteger(total_rows) || Number(total_rows) < 0 || (page.total !== null && total_rows !== page.total)) {
        throw new AssistantImageOutputError("total_rows", "必须是全图完整交易数，并与已核定的总笔数一致");
      }
      if (output.drafts.length > ASSISTANT_RECORD_BATCH_SIZE
        || (outcome === "complete" && output.drafts.length !== Math.min(ASSISTANT_RECORD_BATCH_SIZE, Number(total_rows) - page.start + 1))
        || (outcome === "empty" && (total_rows !== 0 || page.start !== 1))) {
        throw new AssistantImageOutputError("drafts", "笔数必须与本页范围、total_rows 和 outcome 一致");
      }
    }
    return {
      image_index: imageIndex + 1,
      outcome: outcome as AssistantImageBatchOutcome,
      date_context: context,
      date_dependency: dependency,
      ...(page ? { total_rows: Number(total_rows) } : {}),
      output: { ...output, drafts: output.drafts.map(draft => ({
        ...draft, source: { ...draft.source!, image_index: imageIndex + 1 },
      })) },
    };
  };
  // The compact builder above creates a synchronous JSON schema, not a lazy
  // provider schema; retain that concrete document while adding our outcome.
  const base = recognition.schema.jsonSchema as Awaited<typeof recognition.schema.jsonSchema>;
  const draftsSchema = base.properties?.drafts;
  const ownDateEvidence = assistantImageDateEvidenceSchema.extend({ source_image_index: z.literal(imageIndex + 1) });
  const carriedDateEvidence = carriedContext && z.object({
    source_image_index: z.literal(carriedContext.source_image_index), evidence: z.literal(carriedContext.evidence),
  }).strict();
  const dateContextSchema = z.toJSONSchema((carriedDateEvidence ? z.union([ownDateEvidence, carriedDateEvidence]) : ownDateEvidence).nullable(),
    { target: "draft-7" }) as NonNullable<typeof base.properties>[string];
  const dateDependencySchema = z.toJSONSchema(carriedDateEvidence ? carriedDateEvidence.nullable() : z.null(),
    { target: "draft-7" }) as NonNullable<typeof base.properties>[string];
  const schema = jsonSchema<Record<string, unknown>>({
    ...base,
    properties: { ...base.properties,
      ...(page && draftsSchema && typeof draftsSchema === "object" ? { drafts: { ...draftsSchema, maxItems: ASSISTANT_RECORD_BATCH_SIZE } } : {}),
      ...(page ? { total_rows: { type: "integer", minimum: 0 } } : {}),
      outcome: { type: "string", enum: [...outcomeValues] },
      date_context: dateContextSchema,
      date_dependency: dateDependencySchema },
    required: [...(base.required ?? []), "outcome", "date_context", "date_dependency", ...(page ? ["total_rows"] : [])],
  }, { validate: raw => {
    try {
      expandOutput(raw);
      const value = Array.isArray(raw) && raw.length === 1 ? raw[0] : raw;
      return { success: true, value: value as Record<string, unknown> };
    } catch (error) { return { success: false, error: error instanceof Error ? error : new Error(INVALID_BATCH) }; }
  } });
  return { messages, schema, schemaName: "ledger_image_batch", expandOutput };
}

/** A failed page never becomes a review card. Completed pages are checkpointed
 * in source order and revalidated before a resumed request advances its cursor. */
export async function generateAssistantImageBatch(args: AssistantImageBatchInput, signal: AbortSignal): Promise<AssistantImageBatchResult> {
  const pages: AssistantImageBatchResult[] = [];
  let total: number | null = null, start = 1;
  const accept = (raw: AssistantImageBatchResult) => {
    const checked = validateAssistantImageBatchResult(raw, args.imageIndex, args.input.images.length, args.categories, args.members, start);
    if (!Number.isSafeInteger(checked.total_rows) || checked.total_rows! < 0
      || (total !== null && total !== checked.total_rows)) throw new AssistantImageBatchError(INVALID_BATCH);
    if (checked.outcome === "complete" && checked.output.drafts.length !== Math.min(ASSISTANT_RECORD_BATCH_SIZE, checked.total_rows! - start + 1)) throw new AssistantImageBatchError(INVALID_BATCH);
    if (checked.outcome === "empty" && (start !== 1 || checked.total_rows !== 0)) throw new AssistantImageBatchError(INVALID_BATCH);
    total = checked.total_rows!;
    pages.push(checked);
    start += checked.output.drafts.length;
    return checked;
  };
  for (const cached of args.pages ?? []) {
    signal.throwIfAborted();
    if (pages.length && (pages.at(-1)!.outcome !== "complete" || start > total!)) throw new AssistantImageBatchError(INVALID_BATCH);
    accept(cached);
  }
  let requests = 0;
  while (!pages.length || pages.at(-1)!.outcome === "complete" && start <= total!) {
    signal.throwIfAborted();
    if (requests >= (args.maxPages ?? Infinity)) throw new AssistantBatchYield();
    requests++;
    const result = accept(await generateAssistantImagePage({ ...args, page: { start, total } }, signal));
    // Keep ambiguity out of the reusable page cache so an answer/retry can
    // reread that page while retaining earlier financial rows.
    if (result.outcome === "needs_clarification") return result;
    await args.onPage?.(structuredClone(pages));
  }
  const first = pages[0], last = pages.at(-1)!;
  const drafts = pages.flatMap(page => page.output.drafts);
  const dependencies = pages.map(page => page.date_dependency).filter((context): context is AssistantImageDateContext => !!context);
  if (dependencies.some(context => !sameAssistantImageDateContext(context, dependencies[0]))) throw new AssistantImageBatchError(INVALID_BATCH);
  const result: AssistantImageBatchResult = { ...last, outcome: drafts.length ? "complete" : first.outcome,
    date_dependency: dependencies[0] ?? null,
    coverage: { start_row: 1, total_rows: total!, rows: pages.flatMap(page => page.coverage!.rows), fragments: pages.flatMap(page => page.coverage!.fragments) },
    output: { ...last.output, drafts, reply: `本图已完整提取 ${drafts.length} 笔待核对账单。` } };
  if (pages.length > 1) {
    try { validateAssistantImageEvidence(result.coverage, drafts, 1, total!); }
    catch (error) {
      if (!(error instanceof AssistantImageEvidenceError)) throw error;
      // An occurrence can look unique on one page and be ambiguous on the whole image.
      await args.onPage?.([]);
      throw new AssistantImageBatchError(error.message);
    }
  }
  return result;
}

async function generateAssistantImagePage(args: AssistantImageBatchInput, signal: AbortSignal): Promise<AssistantImageBatchResult> {
  const startedAt = Date.now();
  signal.throwIfAborted();
  let request: ReturnType<typeof buildAssistantImageBatch>;
  try { request = buildAssistantImageBatch(args); }
  catch (error) { throw new AssistantImageBatchError(error instanceof Error ? error.message : INVALID_BATCH); }
  const telemetryId = args.telemetryId && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(args.telemetryId)
    ? args.telemetryId : randomUUID();
  const files = [args.input.images[args.imageIndex]];
  console.info("AI image batch prepared", { telemetryId, imageIndex: args.imageIndex + 1,
    imageCount: args.input.images.length, contextFileCount: files.length,
    imageDataUrlChars: files.reduce((sum, image) => sum + image.length, 0),
    promptCharacters: request.messages.reduce((sum, message) => sum + (typeof message.content === "string" ? message.content.length
      : message.content.reduce((size, part) => size + (part.type === "text" ? part.text.length : 0), 0)), 0),
    preparationMs: Date.now() - startedAt });
  let outcome = "failed";
  let attempts = 0;
  let candidate: AssistantImageBatchResult | undefined;
  let evidence: AssistantImageEvidence | undefined;
  let retryFeedback: string | undefined;
  const page = args.page!;
  // All attempts share the original per-image deadline and cancellation. Only
  // recognition is retried; no checkpoint, merge, confirmation or write runs
  // until one complete result passes both output and financial validation.
  const deadline = startedAt + ASSISTANT_IMAGE_BATCH_TIMEOUT_MS;
  const batchSignal = AbortSignal.any([signal, AbortSignal.timeout(Math.max(1, deadline - Date.now()))]);
  try {
    const model = process.env.BAILIAN_ASSISTANT_MODEL?.trim() || BAILIAN_ASSISTANT_MODEL;
    while (attempts < ASSISTANT_IMAGE_BATCH_MAX_ATTEMPTS) {
      signal.throwIfAborted();
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0 || batchSignal.aborted) throw new BailianError(504, "timeout");
      attempts++;
      let stage: "extraction" | "evidence" | "comparison" = "extraction";
      try {
        if (!candidate) {
          const messages: ModelMessage[] = retryFeedback
            ? [...request.messages, { role: "user", content: retryFeedback }]
            : request.messages;
          const raw = await bailianObjectStream<unknown>({
            model,
            thinking: false, temperature: 0.2, maxOutputTokens: 5000, imageDetail: "high",
            timeoutMs: remainingMs, telemetryId,
            messages, schema: request.schema, schemaName: request.schemaName,
          }, () => {}, batchSignal);
          batchSignal.throwIfAborted();
          if (Date.now() >= deadline) throw new BailianError(504, "timeout");
          candidate = validateAssistantImageCandidate(request.expandOutput(raw), args.imageIndex, args.input.images.length, args.categories, args.members, page.start);
          retryFeedback = undefined;
        }
        if (candidate.outcome !== "needs_clarification") {
          if (!evidence) {
            stage = "evidence";
            evidence = await generateAssistantImageEvidence({
              image: args.input.images[args.imageIndex], today: args.input.today, message: args.input.message,
              dateContext: args.dateContext ?? null, page, timeoutMs: Math.max(1, deadline - Date.now()), telemetryId, retryFeedback,
            }, batchSignal);
            batchSignal.throwIfAborted();
            if (Date.now() >= deadline) throw new BailianError(504, "timeout");
          }
          stage = "comparison";
          candidate.coverage = validateAssistantImageEvidence(evidence, candidate.output.drafts, page.start, candidate.total_rows!);
        }
        outcome = candidate.outcome;
        return candidate;
      } catch (error) {
        signal.throwIfAborted();
        if (batchSignal.aborted || Date.now() >= deadline) throw new BailianError(504, "timeout");
        const providerRejectedOutput = error instanceof BailianError && error.status === 422 && error.code === "invalid_output";
        if (!(error instanceof AssistantImageOutputError) && !providerRejectedOutput) throw error;
        const issue = error instanceof AssistantImageOutputError ? error : error.imageValidationError;
        const retry = attempts < ASSISTANT_IMAGE_BATCH_MAX_ATTEMPTS;
        console.info("AI image output rejected", { telemetryId, imageIndex: args.imageIndex + 1, pageStart: page.start,
          stage, attempt: attempts, retry, field: issue?.field, row: issue?.row, rule: issue?.rule ?? "无效的 JSON 或输出结构" });
        if (!retry) {
          throw new AssistantImageBatchError(error instanceof AssistantImageEvidenceError ? error.message : INVALID_RECOGNITION);
        }
        retryFeedback = `本次重试请重新核对原图并返回符合 schema 的完整结果。上次校验失败：${issue?.message ?? "没有返回符合 schema 的 JSON 对象。"}`;
        if (stage !== "evidence") candidate = undefined;
      }
    }
    throw new AssistantImageBatchError(INVALID_BATCH);
  } finally {
    console.info("AI image batch finished", { telemetryId, imageIndex: args.imageIndex + 1,
      imageCount: args.input.images.length, outcome: signal.aborted ? "aborted" : outcome,
      generationMs: Date.now() - startedAt, attempts, version: ASSISTANT_IMAGE_BATCH_VERSION });
  }
}

/** Validate before either saving or reusing a checkpoint. This deliberately
 * keeps original provenance and zero rows for the final cross-image merge.
 */
function validateAssistantImageCandidate(raw: unknown, imageIndex: number, imageCount: number,
  categories: readonly AssistantCategory[], members: readonly AssistantMember[], startRow?: number): AssistantImageBatchResult {
  if (!Number.isInteger(imageCount) || imageCount < 1 || imageCount > MAX_ASSISTANT_IMAGES
    || !Number.isInteger(imageIndex) || imageIndex < 0 || imageIndex >= imageCount
    || !isObject(raw) || raw.image_index !== imageIndex + 1 || !isObject(raw.output)) throw new Error(INVALID_BATCH);
  const output = raw.output as AssistantModelOutput;
  if (raw.total_rows !== undefined && (!Number.isSafeInteger(raw.total_rows) || Number(raw.total_rows) < 0)) throw new Error(INVALID_BATCH);
  if (!Array.isArray(output.drafts) || typeof output.reply !== "string" || output.reply.length > 4000
    || output.query !== null || (output.update !== undefined && output.update !== null)
    || (output.undo !== undefined && output.undo !== null)) throw new Error(INVALID_BATCH);
  if (startRow === undefined && raw.total_rows !== undefined && raw.outcome === "complete" && raw.total_rows !== output.drafts.length) throw new Error(INVALID_BATCH);
  checkOutcome(raw.outcome, output);
  const dateContext = parseDateContext(raw.date_context, imageCount);
  const dependency = parseDateContext(raw.date_dependency, imageCount);
  checkDateDependency(dependency, dateContext, imageIndex + 1, raw.outcome as AssistantImageBatchOutcome);
  if (dateContext && (dateContext.source_image_index > imageIndex + 1 || raw.outcome === "needs_clarification")) throw new Error(INVALID_BATCH);
  output.drafts.forEach((draft, rowIndex) => {
    if (!isObject(draft)) throw new Error(INVALID_BATCH);
    checkSource(draft.source, imageIndex + 1, (startRow ?? 1) + rowIndex);
    if (!(draft.category_id === null || categories.some(category => category.id === draft.category_id))
      || !(draft.member_id === null || members.some(member => member.id === draft.member_id))) throw new Error("截图识别所用分类或成员已变更，请重新识别。");
  });
  const merged = mergeAssistantImageImport(output, 1).output as AssistantModelOutput;
  try { validatePlan(merged, [...categories], [...members], randomUUID); }
  catch (error) {
    if (!(error instanceof AssistantDraftValidationError)) throw error;
    throw new AssistantImageOutputError(error.field, error.rule, merged.drafts[error.rowIndex].source!.row_index);
  }
  return { image_index: imageIndex + 1, outcome: raw.outcome as AssistantImageBatchOutcome,
    date_context: dateContext, date_dependency: dependency,
    ...(raw.total_rows !== undefined ? { total_rows: Number(raw.total_rows) } : {}), output };
}

/** Financial success needs independent evidence, including after cache restore.
 * A matching self-reported count cannot establish coverage of the image. */
export function validateAssistantImageBatchResult(raw: unknown, imageIndex: number, imageCount: number,
  categories: readonly AssistantCategory[], members: readonly AssistantMember[], startRow?: number): AssistantImageBatchResult {
  const result = validateAssistantImageCandidate(raw, imageIndex, imageCount, categories, members, startRow);
  if (result.outcome !== "needs_clarification") {
    result.coverage = validateAssistantImageEvidence((raw as AssistantImageBatchResult).coverage, result.output.drafts, startRow ?? 1, result.total_rows ?? result.output.drafts.length);
  }
  return result;
}

/** Checkpoint outputs remain internal until every target has completed. Sorting
 * by the original image number preserves the adjacent-boundary merge contract.
 */
export function finalizeAssistantImageBatches(raw: unknown[], imageCount: number, categories: AssistantCategory[], members: AssistantMember[]): AssistantPlan {
  if (!Number.isInteger(imageCount) || imageCount < 1 || imageCount > MAX_ASSISTANT_IMAGES
    || !Array.isArray(raw) || raw.length !== imageCount) throw new Error(INVALID_BATCH);
  const results = raw.slice().sort((a, b) => Number((a as AssistantImageBatchResult)?.image_index) - Number((b as AssistantImageBatchResult)?.image_index));
  // Validate every target even when another one needs clarification: a corrupt
  // cached result cannot be hidden behind a harmless chat result.
  const checked = results.map((result, index) => validateAssistantImageBatchResult(result, index, imageCount, categories, members));
  const clarification = checked.filter(result => result.outcome === "needs_clarification");
  if (clarification.length) return validatePlan({
    action: "chat", reply: `截图识别尚未完成，暂未生成待确认账单。${clarification.map(result => `第${result.image_index}张：${result.output.reply.slice(0, 500)}`).join("\n")}`,
    drafts: [], query: null, update: null, undo: null,
  }, categories, members, randomUUID);
  const drafts = checked.flatMap(result => result.output.drafts);
  const descriptionsToReview = new Set<AssistantModelOutput["drafts"][number]>();
  const descriptionWarnings = checked.flatMap(result => {
    const disputed = assistantImageDescriptionsToReview(result.coverage!, result.output.drafts);
    for (const draft of disputed) descriptionsToReview.add(draft);
    return disputed.length ? [`第 ${result.image_index} 张截图有 ${disputed.length} 笔交易描述待核对。`] : [];
  });
  // Each page observes the whole image, so an edge fragment may recur on
  // several pages. Preserve its source image and show identical observations once.
  const excludedFragments = checked.flatMap(result => {
    const fragments = new Map(result.coverage!.fragments.map(fragment => [JSON.stringify([fragment.text, fragment.reason]), fragment]));
    return [...fragments.values()].map(fragment => ({ image_index: result.image_index, ...fragment }));
  });
  const empty = checked.filter(result => result.outcome === "empty");
  const merged = mergeAssistantImageImport({
    action: "record", reply: "已生成待确认草稿，请核对金额、日期、年份和截图重叠部分后确认入账。",
    drafts, query: null, update: null, undo: null,
  }, imageCount, descriptionsToReview);
  const plan = !drafts.length ? validatePlan({
    action: "chat", reply: `本次截图没有可生成的收支草稿。${empty.map(result => `第${result.image_index}张：${result.output.reply.slice(0, 500)}`).join("\n")}`,
    drafts: [], query: null, update: null, undo: null,
  }, categories, members, randomUUID) : validatePlan(merged.output, categories, members, randomUUID);
  if (merged.summary || descriptionWarnings.length || excludedFragments.length) {
    const summary = merged.summary ?? {
      image_count: imageCount, extracted_count: drafts.length, removed_duplicates: 0, retained_count: plan.drafts.length,
      review_required: false, warnings: [],
    };
    summary.warnings.push(...descriptionWarnings);
    if (descriptionWarnings.length || excludedFragments.length) summary.review_required = true;
    if (excludedFragments.length) summary.excluded_fragments = excludedFragments;
    plan.import_summary = summary;
    if (drafts.length && (merged.summary || descriptionWarnings.length)) plan.reply = assistantImageImportReply(summary);
  }
  if (drafts.length && empty.length) plan.reply += `第${empty.map(result => result.image_index).join("、")}张未生成非零收支草稿，请核对。`;
  return plan;
}
