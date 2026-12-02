import { parseBuffer } from 'music-metadata';
import {
  QuotaClampError,
  quotaFromFloatChecked,
  quotaFromFloatStrict,
  quotaRoundChecked,
  type QuotaClamp,
} from '../common/quota-math';
import { marshal, unmarshal } from '../common/json';
import { count } from '../tokenkit/tokenizer';
import { parseAudioRequest } from '../relaykit/dto/audio';
import { TokenType } from '../relaykit/types/request-meta';
import { invalidRequest } from '../relay/errors';

export interface ParsedAudioRequest {
  model: string;
  isStream: boolean;
  responseFormat: string;
  promptTokens: number;
  request: Record<string, unknown>;
  form: FormData | null;
  usageClamp?: QuotaClamp | null;
}

export interface AudioUsageEstimate {
  tokens: number;
  clamp: QuotaClamp | null;
}

export async function parseAudioGatewayRequest(
  body: unknown,
  contentType: string | undefined,
  speech: boolean,
): Promise<ParsedAudioRequest> {
  if (speech) {
    const audio = parseAudioRequest(body);
    if (audio.model === '') throw invalidRequest('model is required', 'model');
    return {
      model: audio.model,
      isStream: audio.isStream(),
      responseFormat: audio.response_format,
      promptTokens:
        audio.getTokenCountMeta().tokenType === TokenType.Tokenizer
          ? count(audio.model, audio.input)
          : Array.from(audio.input).length,
      request: unmarshal(marshal(audio)) as Record<string, unknown>,
      form: null,
    };
  }

  if (!Buffer.isBuffer(body)) throw invalidRequest('file is required', 'file');
  const header = contentType?.split(';', 1)[0].trim().toLowerCase() ?? '';
  if (header !== 'multipart/form-data' || !contentType?.toLowerCase().includes('boundary=')) {
    throw invalidRequest('multipart/form-data with a file is required', 'file');
  }

  let form: FormData;
  try {
    form = await new Response(new Uint8Array(body), {
      headers: { 'content-type': contentType },
    }).formData();
  } catch {
    throw invalidRequest('invalid multipart form data', 'file');
  }
  const model = form.get('model');
  if (typeof model !== 'string' || model === '') throw invalidRequest('model is required', 'model');
  const files = form.getAll('file').filter((value): value is File => value instanceof File);
  if (files.length === 0) throw invalidRequest('file is required', 'file');

  let promptTokens = 0;
  let clamp: QuotaClamp | null = null;
  for (const file of files) {
    const tokens = await audioFileTokens(file);
    try {
      promptTokens = quotaFromFloatStrict(promptTokens + tokens.tokens);
    } catch (error) {
      if (error instanceof QuotaClampError) throw invalidRequest(error.message, 'file');
      throw error;
    }
    clamp ??= tokens.clamp;
  }
  const responseFormat = form.get('response_format');
  return {
    model,
    isStream: false,
    responseFormat: typeof responseFormat !== 'string' || responseFormat === '' ? 'json' : responseFormat,
    promptTokens,
    request: {},
    form,
    usageClamp: clamp,
  };
}

export async function speechUsageTokens(body: Buffer | null, responseFormat: string): Promise<AudioUsageEstimate> {
  if (body === null || body.length === 0) return { tokens: 0, clamp: null };
  if (responseFormat.toLowerCase() === 'pcm') {
    return durationTokens(body.length / (24_000 * 2));
  }
  try {
    const metadata = await parseBuffer(body);
    if (
      typeof metadata.format.duration !== 'number' ||
      !Number.isFinite(metadata.format.duration) ||
      metadata.format.duration <= 0
    ) {
      throw new Error('audio duration is unavailable');
    }
    return durationTokens(metadata.format.duration);
  } catch {
    const [tokens, clamp] = quotaFromFloatChecked(Math.ceil(body.length / 1000));
    return { tokens, clamp };
  }
}

function durationTokens(seconds: number): AudioUsageEstimate {
  const [tokens, clamp] = quotaRoundChecked(Math.ceil(seconds) / 60 * 1000);
  return { tokens, clamp };
}

async function audioFileTokens(file: File): Promise<AudioUsageEstimate> {
  try {
    const bytes = Buffer.from(await file.arrayBuffer());
    const metadata = await parseBuffer(bytes);
    if (
      typeof metadata.format.duration !== 'number' ||
      !Number.isFinite(metadata.format.duration) ||
      metadata.format.duration < 0
    ) {
      throw new Error('audio duration is unavailable');
    }
    return durationTokens(Math.max(metadata.format.duration, 0));
  } catch {
    throw invalidRequest('error getting audio duration', 'file');
  }
}
