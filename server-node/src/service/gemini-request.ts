import { MAX_TOKENS_LIMIT } from '../common/constants';
import { MAX_QUOTA } from '../common/quota-math';
import { invalidRequest } from '../relay/errors';
import {
  geminiBatchEmbeddingRequestFrom,
  geminiBatchEmbeddingRequestGetTokenCountMeta,
  geminiBatchEmbeddingRequestSetModelName,
  geminiChatRequestFrom,
  geminiChatRequestGetTokenCountMeta,
  geminiChatRequestIsStream,
  geminiEmbeddingRequestFrom,
  geminiEmbeddingRequestGetTokenCountMeta,
  geminiEmbeddingRequestSetModelName,
  type GeminiChatContent,
  type GeminiChatRequest,
} from '../relaykit/dto/gemini';
import {
  marshalGeminiBatchEmbeddingRequest,
  marshalGeminiChatRequest,
  marshalGeminiEmbeddingRequest,
} from '../relaykit/dto/gemini-wire';
import { FileType } from '../relaykit/types/request-meta';
import { imageTokens } from '../tokenkit/image';
import { count } from '../tokenkit/tokenizer';


export type GeminiRequestKind = 'chat' | 'embedding' | 'batch_embedding';

export interface ParsedGeminiRequest {
  kind: GeminiRequestKind;
  model: string;
  isStream: boolean;
  raw: Record<string, unknown>;
}

export function parseGeminiRequest(
  path: string,
  body: unknown,
  engineModel = '',
): ParsedGeminiRequest {
  const model = geminiPathModel(path, engineModel);
  if (model === '') throw invalidRequest('model is required', 'model');
  const kind = engineModel !== '' || path.includes(':embedContent')
    ? 'embedding'
    : path.includes(':batchEmbedContents')
      ? 'batch_embedding'
      : 'chat';
  if (kind === 'embedding' || kind === 'batch_embedding') {
    return { kind, model, isStream: false, raw: asRecord(body) };
  }

  const request = geminiChatRequestFrom(body);
  if ((request.contents?.length ?? 0) === 0 && (request.requests?.length ?? 0) === 0) {
    throw invalidRequest('contents is required', 'contents');
  }
  const maxOutputTokens = generationMaxOutputTokens(body);
  if (maxOutputTokens !== undefined) {
    if (!Number.isSafeInteger(maxOutputTokens) || maxOutputTokens < 0 || maxOutputTokens > MAX_TOKENS_LIMIT) {
      throw invalidRequest('maxOutputTokens is invalid', 'maxOutputTokens');
    }
    request.generationConfig.maxOutputTokens = maxOutputTokens;
  }
  return { kind, model, isStream: geminiChatRequestIsStream(request, path), raw: asRecord(body) };
}

export function geminiPathModel(path: string, engineModel = ''): string {
  const pathname = path.split('?')[0];
  if (pathname.endsWith('/embeddings') && pathname.includes('/engines/')) return engineModel;
  const modelsAt = pathname.indexOf('/models/');
  if (modelsAt === -1) return '';
  const remainder = pathname.slice(modelsAt + '/models/'.length);
  const actionAt = remainder.indexOf(':');
  return actionAt === -1 ? remainder : remainder.slice(0, actionAt);
}

export function estimateGeminiPromptTokens(model: string, parsed: ParsedGeminiRequest): number {
  let mediaTokens = 0;
  let promptTokens: number;
  if (parsed.kind === 'embedding') {
    promptTokens = count(model, geminiEmbeddingRequestGetTokenCountMeta(geminiEmbeddingRequestFrom(parsed.raw)).combineText ?? '');
  } else if (parsed.kind === 'batch_embedding') {
    promptTokens = count(
      model,
      geminiBatchEmbeddingRequestGetTokenCountMeta(geminiBatchEmbeddingRequestFrom(parsed.raw)).combineText ?? '',
    );
  } else {
    const meta = geminiChatRequestGetTokenCountMeta(geminiChatRequestFrom(parsed.raw));
    for (const file of meta.files ?? []) {
      switch (file.fileType) {
        case FileType.Image:
          mediaTokens += imageTokens(model, { detail: file.detail ?? '' });
          break;
        case FileType.Audio:
          mediaTokens += 256;
          break;
        case FileType.Video:
          mediaTokens += 8192;
          break;
        default:
          mediaTokens += 4096;
          break;
      }
    }
    promptTokens = count(model, meta.combineText ?? '') + mediaTokens;
  }
  return Math.min(MAX_QUOTA, promptTokens);
}

export interface GeminiRequestSettings {
  systemPrompt?: string;
  systemPromptOverride?: boolean;
  passThroughBodyEnabled?: boolean;
}

export function convertGeminiRequest(
  parsed: ParsedGeminiRequest,
  upstreamModel: string,
  settings: GeminiRequestSettings,
): Record<string, unknown> {
  if (parsed.kind === 'embedding') {
    const request = geminiEmbeddingRequestFrom(parsed.raw);
    geminiEmbeddingRequestSetModelName(request, `models/${upstreamModel}`);
    return marshalGeminiEmbeddingRequest(request);
  }
  if (parsed.kind === 'batch_embedding') {
    const request = geminiBatchEmbeddingRequestFrom(parsed.raw);
    geminiBatchEmbeddingRequestSetModelName(request, `models/${upstreamModel}`);
    return marshalGeminiBatchEmbeddingRequest(request);
  }
  if (settings.passThroughBodyEnabled === true) return { ...parsed.raw };

  const request = geminiChatRequestFrom(parsed.raw);
  const contents = request.contents ?? [];
  if (contents.length > 0 && contents[0].role === '') contents[0].role = 'user';
  for (const content of contents) {
    for (const part of content.parts ?? []) {
      if ((part.fileData?.mimeType ?? '') === '' && part.fileData?.fileUri?.includes('www.youtube.com') === true) {
        part.fileData.mimeType = 'video/webm';
      }
    }
  }
  applySystemPrompt(request, settings.systemPrompt ?? '', settings.systemPromptOverride === true);
  return marshalGeminiChatRequest(request);
}

function generationMaxOutputTokens(body: unknown): number | undefined {
  const source = asRecord(body);
  const generation = asRecord(source.generationConfig);
  const raw = generation.max_output_tokens ?? generation.maxOutputTokens;
  if (raw === undefined || raw === null) return undefined;
  return typeof raw === 'number' ? raw : Number.NaN;
}

function applySystemPrompt(request: GeminiChatRequest, prompt: string, override: boolean): void {
  if (prompt !== '') {
    if (request.systemInstructions === undefined) {
      request.systemInstructions = { parts: [{ text: prompt }] };
    } else if ((request.systemInstructions.parts?.length ?? 0) === 0) {
      request.systemInstructions.parts = [{ text: prompt }];
    } else if (override) {
      const target = request.systemInstructions.parts?.find((part) => part.text !== undefined && part.text !== '');
      if (target === undefined) {
        (request.systemInstructions.parts ??= []).unshift({ text: prompt });
      } else {
        target.text = `${prompt}\n${target.text ?? ''}`;
      }
    }
  }
  if (request.systemInstructions !== undefined && !hasSystemInstructionText(request.systemInstructions)) {
    request.systemInstructions = undefined;
  }
}

function hasSystemInstructionText(content: GeminiChatContent): boolean {
  return (content.parts ?? []).some((part) => part.text !== undefined && part.text !== '');
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}
