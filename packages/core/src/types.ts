export type BlockType =
  | 'heading'
  | 'text'
  | 'equation'
  | 'table'
  | 'figure_caption'
  | 'list'
  | 'code'
  | 'footnote'
  | 'other';

/**
 * Normalized bounding box [x0, y0, x1, y1] in 0..1000 space with top-left origin.
 */
export type BBox = [number, number, number, number];

export interface SourceBlock {
  id: string;
  page: number; // 0-based page index
  type: BlockType;
  bbox?: BBox;
  src: string;
  /** Normalized length before optional truncation in the on-disk index. */
  sourceLength?: number;
  level?: number; // heading level 1..6 when type === 'heading'
  /** Optional parser hint for planning translation. Never used as a replacement for the anchor ID. */
  role?: 'running' | 'author' | 'affiliation' | 'reference' | 'metadata' | 'toc';
}

export interface TranslatedBlock extends SourceBlock {
  translated: string;
}

export interface ZmtMetaBlock {
  id: string;
  page: number;
  type: BlockType;
  bbox?: BBox;
  src: string;
  sourceLength?: number;
  level?: number;
  role?: SourceBlock['role'];
}

export interface ZmtDocumentMeta {
  version: 1;
  coordSpace: 'norm1000';
  sourceFile?: string;
  title?: string;
  parser?: string;
  model?: string;
  targetLang?: string;
  createdAt: string;
  blocks: ZmtMetaBlock[];
}

export interface ZmtDocument {
  meta: ZmtDocumentMeta;
  blocks: TranslatedBlock[];
  markdown: string;
}

export interface PdfSelectionInput {
  pageIndex: number; // 0-based page index
  text: string;
  /** Optional selection rectangles in norm1000 top-left coordinates */
  rects?: BBox[];
}

export interface MatchResult {
  blockId: string;
  page: number;
  score: number;
  textScore: number;
  iouScore: number;
  pageDelta: number;
}

export interface CoverPageDecision {
  page: number;
  ruleId: string;
  publisher: string;
  matchedSignals: string[];
}

export interface PdfJumpTarget {
  blockId: string;
  page: number;
  bbox?: BBox;
  src?: string;
}

export type ProgressStage = 'parsing' | 'translating' | 'assembling' | 'saving' | 'done';

export type LlmProviderCategory = 'international' | 'domestic' | 'local' | 'custom';

export type LlmProviderId =
  | 'openai'
  | 'gemini'
  | 'anthropic'
  | 'openrouter'
  | 'xai'
  | 'groq'
  | 'deepseek'
  | 'dashscope'
  | 'volcengine'
  | 'zhipu'
  | 'moonshot'
  | 'siliconflow'
  | 'minimax'
  | 'ollama'
  | 'lmstudio'
  | 'local-openai'
  | 'custom';

export interface LlmProviderPreset {
  id: LlmProviderId;
  name: string;
  category: LlmProviderCategory;
  defaultBaseUrl: string;
  defaultModel: string;
  modelPlaceholder: string;
  requiresApiKey: boolean;
  apiKeyPlaceholder: string;
  note?: string;
}

export type ReasoningEffort = 'auto' | 'minimal' | 'low' | 'medium' | 'high';

export interface HttpByteStreamReader {
  read(): Promise<{ done: boolean; value?: Uint8Array }>;
  cancel?(reason?: unknown): Promise<void>;
  releaseLock?(): void;
}

export interface ProgressEvent {
  stage: ProgressStage;
  message: string;
  current?: number;
  total?: number;
  partialBlocks?: TranslatedBlock[];
  /** Session-only outcome, independent of textual equality. */
  summary?: { translated: number; preserved: number; missingIds: string[] };
  /** When true, update transient progress status without appending a permanent log entry. */
  ephemeral?: boolean;
}

export interface HttpResponseLike {
  ok: boolean;
  status: number;
  statusText: string;
  headers: { get(name: string): string | null };
  body?: { getReader(): HttpByteStreamReader } | null;
  json(): Promise<unknown>;
  text(): Promise<string>;
  arrayBuffer(): Promise<ArrayBuffer>;
}

export type HttpFetch = (
  url: string,
  init?: {
    method?: string;
    headers?: Record<string, string>;
    body?: string | Uint8Array | ArrayBuffer;
    signal?: AbortSignal;
    timeoutMs?: number;
    stream?: boolean;
  }
) => Promise<HttpResponseLike>;

export interface ParsePdfInput {
  pdfBytes: Uint8Array;
  fileName: string;
  onProgress?: (event: ProgressEvent) => void;
  signal?: AbortSignal;
}

export interface PdfParser {
  readonly name: string;
  parse(input: ParsePdfInput): Promise<SourceBlock[]>;
}

export interface PaperContext {
  title?: string;
  journal?: string;
}

export interface TranslatorConfig {
  provider?: LlmProviderId;
  baseUrl: string;
  apiKey: string;
  model: string;
  targetLang?: string;
  reasoningEffort?: ReasoningEffort;
  /** Idle / first-byte timeout in milliseconds. Resets on every streamed chunk or SSE heartbeat. */
  timeoutMs?: number;
  /** Prefer SSE streaming when supported by the server and fetch adapter (defaults to true). */
  stream?: boolean;
  translationMode?: 'auto' | 'small';
  maxBatchChars?: number;
  maxBatchBlocks?: number;
  contextBlocks?: number;
  temperature?: number;
  fetchImpl?: HttpFetch;
  sleepImpl?: (ms: number, signal?: AbortSignal) => Promise<void>;
  setTimeoutImpl?: (fn: () => void, ms: number) => unknown;
  clearTimeoutImpl?: (id: unknown) => void;
  createAbortControllerImpl?: () => { signal: AbortSignal; abort(): void };
  customSystemPrompt?: string;
  /** Appended terminology/style guidance, leaving the format contract in place. */
  translationPrompt?: string;
  filterNonContent?: boolean;
  filterCoverPage?: boolean;
}
