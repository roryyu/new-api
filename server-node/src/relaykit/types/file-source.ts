/**
 * Where a message's file content came from.
 *
 * An image, audio, file or video part of a request is either a URL the gateway
 * may fetch or inline base64 it already holds, and the same value travels
 * through protocol conversion, token counting and the upload to the next
 * provider. The two implementations differ in three observable ways: the
 * identifier an operator log shows, whether the raw content can be dropped to
 * save memory (`clearRawData` keeps a short base64 string), and whether the data
 * lives on disk behind a cache file that has to be removed.
 *
 * The original implementation guards the disk cache with a mutex; Node runs one request per turn of the
 * event loop, so the `closed` flag alone reproduces the "disk cache already
 * closed" error.
 */

import { rmSync } from 'node:fs';
import { readFile } from 'node:fs/promises';

/** `image.Config` plus the format name, the part of it the gateway reads. */
export interface ImageConfig {
  width: number;
  height: number;
  format: string;
}

/** `types.FileSource`. */
export interface FileSource {
  isUrl(): boolean;
  getIdentifier(): string;
  getRawData(): string;
  clearRawData(): void;
  setCache(data: CachedFileData | null): void;
  getCache(): CachedFileData | null;
  hasCache(): boolean;
  clearCache(): void;
  isRegistered(): boolean;
  setRegistered(registered: boolean): void;
}

abstract class BaseFileSource implements FileSource {
  private cachedData: CachedFileData | null = null;
  private cacheLoaded = false;
  private registered = false;

  abstract isUrl(): boolean;
  abstract getIdentifier(): string;
  abstract getRawData(): string;
  abstract clearRawData(): void;

  setCache(data: CachedFileData | null): void {
    this.cachedData = data;
    this.cacheLoaded = true;
  }

  getCache(): CachedFileData | null {
    return this.cachedData;
  }

  /** `HasCache` needs the flag as well as the value: an explicit null still counts as loaded. */
  hasCache(): boolean {
    return this.cacheLoaded && this.cachedData !== null;
  }

  clearCache(): void {
    this.cachedData?.close();
    this.cachedData = null;
    this.cacheLoaded = false;
  }

  isRegistered(): boolean {
    return this.registered;
  }

  setRegistered(registered: boolean): void {
    this.registered = registered;
  }
}

/** `types.URLSource`. */
export class UrlFileSource extends BaseFileSource {
  constructor(readonly url: string) {
    super();
  }

  isUrl(): boolean {
    return true;
  }

  getIdentifier(): string {
    return this.url.length > 100 ? `${this.url.slice(0, 100)}...` : this.url;
  }

  getRawData(): string {
    return this.url;
  }

  clearRawData(): void {
    // A URL is not the content, so there is nothing to release.
  }
}

/** `types.Base64Source`. */
export class Base64FileSource extends BaseFileSource {
  constructor(
    private base64Data: string,
    readonly mimeType: string,
  ) {
    super();
  }

  isUrl(): boolean {
    return false;
  }

  getIdentifier(): string {
    return this.base64Data.length > 50
      ? `base64:${this.base64Data.slice(0, 50)}...`
      : `base64:${this.base64Data}`;
  }

  getRawData(): string {
    return this.base64Data;
  }

  /** Only a payload worth releasing is dropped; a small one stays. */
  clearRawData(): void {
    if (this.base64Data.length > 1024) this.base64Data = '';
  }
}

/** `types.NewURLFileSource`. */
export function newUrlFileSource(url: string): UrlFileSource {
  return new UrlFileSource(url);
}

/** `types.NewBase64FileSource`. */
export function newBase64FileSource(base64Data: string, mimeType: string): Base64FileSource {
  return new Base64FileSource(base64Data, mimeType);
}

/** `types.NewFileSourceFromData`: an http(s) string is a URL, anything else is inline data. */
export function newFileSourceFromData(data: string, mimeType: string): FileSource {
  if (data.startsWith('http://') || data.startsWith('https://')) return newUrlFileSource(data);
  return newBase64FileSource(data, mimeType);
}

/** `types.CachedFileData`: a small file in memory, a large one as a cache file. */
export class CachedFileData {
  /** `types.CachedFileData.MimeType`. */
  mimeType: string;
  imageConfig: ImageConfig | null = null;
  imageFormat = '';
  diskSize = 0;
  /** Set when the cache file was written: `close()` reports the bytes it held. */
  onClose: ((size: number) => void) | null = null;

  private diskClosed = false;
  private statDecremented = false;

  private constructor(
    private base64Data: string,
    /** `MimeType`: mutable because a sniffed image header replaces a blank type. */
    mimeType: string,
    readonly size: number,
    private readonly diskPath: string,
    private readonly disk: boolean,
  ) {
    this.mimeType = mimeType;
  }

  /** `NewMemoryCachedData`. */
  static memory(base64Data: string, mimeType: string, size: number): CachedFileData {
    return new CachedFileData(base64Data, mimeType, size, '', false);
  }

  /** `NewDiskCachedData`. */
  static disk(diskPath: string, mimeType: string, size: number): CachedFileData {
    return new CachedFileData('', mimeType, size, diskPath, true);
  }

  async getBase64Data(): Promise<string> {
    if (!this.disk) return this.base64Data;
    if (this.diskClosed) throw new Error('disk cache already closed');
    try {
      return (await readFile(this.diskPath)).toString();
    } catch (error) {
      throw new Error(`failed to read from disk cache: ${(error as Error).message}`);
    }
  }

  setBase64Data(data: string): void {
    if (!this.disk) this.base64Data = data;
  }

  isDiskCache(): boolean {
    return this.disk;
  }

  /** `Close`: forget the bytes, and for a disk file remove it and report once. */
  close(): void {
    if (!this.disk) {
      this.base64Data = '';
      return;
    }
    if (this.diskClosed) return;
    this.diskClosed = true;
    if (this.diskPath === '') return;
    try {
      rmSync(this.diskPath);
      if (!this.statDecremented && this.onClose !== null) {
        this.onClose(this.diskSize);
        this.statDecremented = true;
      }
    } catch {
      // The original implementation returns the removal error to its caller; the cache is closed either way.
    }
  }
}
