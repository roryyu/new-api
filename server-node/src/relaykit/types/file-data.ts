/** `types.LocalFileData` — a file the gateway holds after fetching or decoding it. */
export interface LocalFileData {
  mimeType: string;
  base64Data: string;
  url: string;
  /** Bytes, which the original implementation keeps as `int64`. */
  size: number;
}
