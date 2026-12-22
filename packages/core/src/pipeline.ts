import { serializeZmtMarkdown, type MetaWithoutBlocks } from './format/markdownCodec.js';
import type {
  PaperContext,
  PdfParser,
  ProgressEvent,
  TranslatedBlock,
  ZmtDocument,
  ZmtDocumentMeta,
} from './types.js';
import { OpenAITranslator } from './translator/openaiTranslator.js';

export interface TranslatePdfOptions {
  pdfBytes: Uint8Array;
  fileName: string;
  parser: PdfParser;
  translator: OpenAITranslator;
  meta?: Partial<MetaWithoutBlocks>;
  paper?: PaperContext;
  onProgress?: (event: ProgressEvent) => void;
  signal?: AbortSignal;
}

export async function translatePdfToZmtDocument(options: TranslatePdfOptions): Promise<ZmtDocument> {
  const { pdfBytes, fileName, parser, translator, onProgress, signal } = options;
  const sourceBlocks = await parser.parse({ pdfBytes, fileName, onProgress, signal });

  const translatedBlocks = await translator.translateBlocks(sourceBlocks, {
    paper: options.paper ?? { title: options.meta?.title },
    onProgress,
    signal,
  });

  onProgress?.({ stage: 'assembling', message: '正在组装 Markdown 文档与锚点索引...' });
  const metaInput: MetaWithoutBlocks = {
    sourceFile: fileName,
    parser: parser.name,
    ...options.meta,
  };
  const markdown = serializeZmtMarkdown(metaInput, translatedBlocks);
  const meta: ZmtDocumentMeta = {
    version: 1,
    coordSpace: 'norm1000',
    createdAt: metaInput.createdAt ?? new Date().toISOString(),
    ...metaInput,
    blocks: translatedBlocks.map((b) => ({
      id: b.id,
      page: b.page,
      type: b.type,
      ...(b.bbox ? { bbox: b.bbox } : {}),
      ...(b.level !== undefined ? { level: b.level } : {}),
      ...(b.role ? { role: b.role } : {}),
      src: b.src,
    })),
  };

  return {
    meta,
    blocks: translatedBlocks,
    markdown,
  };
}

export function assembleZmtFromTranslatedBlocks(
  blocks: TranslatedBlock[],
  metaInput: MetaWithoutBlocks = {}
): ZmtDocument {
  const markdown = serializeZmtMarkdown(metaInput, blocks);
  const meta: ZmtDocumentMeta = {
    version: 1,
    coordSpace: 'norm1000',
    createdAt: metaInput.createdAt ?? new Date().toISOString(),
    ...metaInput,
    blocks: blocks.map((b) => ({
      id: b.id,
      page: b.page,
      type: b.type,
      ...(b.bbox ? { bbox: b.bbox } : {}),
      ...(b.level !== undefined ? { level: b.level } : {}),
      ...(b.role ? { role: b.role } : {}),
      src: b.src,
    })),
  };
  return {
    meta,
    blocks,
    markdown,
  };
}
