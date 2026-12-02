/**
 * `relaykit/types/request_meta.go` — what token counting is given to work with.
 *
 * A request is reduced to one combined text plus a list of files before any
 * tokenizer runs, and the same shape carries the billing multipliers resolved
 * from the request. `combineText` is what the count is actually taken from, so
 * the order and the join (`\n`) are part of the number a customer is billed.
 */

import type { FileSource } from './file-source';

/** `types.FileType`. */
export const FileType = {
  Image: 'image',
  Audio: 'audio',
  Video: 'video',
  File: 'file',
} as const;

export type FileType = (typeof FileType)[keyof typeof FileType];

/** `types.TokenType` — which counter produced the number. */
export const TokenType = {
  TextNumber: 'text_number',
  Tokenizer: 'tokenizer',
  Image: 'image',
} as const;

export type TokenType = (typeof TokenType)[keyof typeof TokenType];

/** `types.TokenCountMeta`. */
export interface TokenCountMeta {
  tokenType?: TokenType;
  combineText?: string;
  toolsCount?: number;
  nameCount?: number;
  messagesCount?: number;
  files?: FileMeta[];
  maxTokens?: number;
  imagePriceRatio?: number;
  /** Validated request multipliers used by pre-consume billing. */
  billingRatios?: Record<string, number>;
}

/** `types.FileMeta` — Go embeds `FileType`, so the type is a field here. */
export interface FileMeta {
  fileType: FileType;
  source: FileSource;
  detail?: string;
}

/** `types.NewFileMeta`. */
export function newFileMeta(fileType: FileType, source: FileSource): FileMeta {
  return { fileType, source };
}

/** `types.NewImageFileMeta`. */
export function newImageFileMeta(source: FileSource, detail: string): FileMeta {
  return { fileType: FileType.Image, source, detail };
}

/** `FileMeta.GetIdentifier`, the handle an operator log shows. */
export function fileMetaIdentifier(meta: FileMeta): string {
  return meta.source ? meta.source.getIdentifier() : 'unknown';
}

/** `FileMeta.IsURL`. */
export function fileMetaIsUrl(meta: FileMeta): boolean {
  return meta.source !== null && meta.source !== undefined && meta.source.isUrl();
}

/** `FileMeta.GetRawData`, deprecated in Go in favour of the source itself. */
export function fileMetaRawData(meta: FileMeta): string {
  return meta.source ? meta.source.getRawData() : '';
}

/** `types.RequestMeta`. */
export interface RequestMeta {
  originalModelName: string;
  userUsingGroup: string;
  promptTokens: number;
  preConsumedQuota: number;
}
