/**
 * `relaykit/types/endpoint_type.go` and `relay_format.go` — the names of the
 * API surfaces a channel can serve and the protocol a request arrived in.
 *
 * An endpoint type is what the pricing and routing tables key on
 * (`supported_endpoint_types` on the model list), and a relay format selects the
 * adaptor chain. Both travel as their literal strings, so a client-visible
 * model list shows exactly these values.
 */

/** `types.EndpointType`. */
export const EndpointType = {
  OpenAi: 'openai',
  OpenAiResponse: 'openai-response',
  OpenAiResponseCompact: 'openai-response-compact',
  OpenAiAlphaSearch: 'openai-alpha-search',
  DeepSeekToolsSearch: 'deepseek-tools-search',
  DeepSeekToolsFetch: 'deepseek-tools-fetch',
  Anthropic: 'anthropic',
  Gemini: 'gemini',
  JinaRerank: 'jina-rerank',
  ImageGeneration: 'image-generation',
  Embeddings: 'embeddings',
  OpenAiVideo: 'openai-video',
} as const;

export type EndpointType = (typeof EndpointType)[keyof typeof EndpointType];

/**
 * `types.FinishReason*` — shared by the OpenAI-compatible response formats. Go
 * declares them as vars because converters take their address for `*string`
 * fields; taking a field's address has no meaning here, so they are constants.
 */
export const FinishReason = {
  Stop: 'stop',
  ToolCalls: 'tool_calls',
  Length: 'length',
  FunctionCall: 'function_call',
  ContentFilter: 'content_filter',
} as const;

export type FinishReason = (typeof FinishReason)[keyof typeof FinishReason];

/** `types.RelayFormat`. */
export const RelayFormat = {
  OpenAi: 'openai',
  Claude: 'claude',
  Gemini: 'gemini',
  OpenAiResponses: 'openai_responses',
  OpenAiResponsesCompaction: 'openai_responses_compaction',
  OpenAiAlphaSearch: 'openai_alpha_search',
  DeepSeekTools: 'deepseek_tools',
  OpenAiAudio: 'openai_audio',
  OpenAiImage: 'openai_image',
  OpenAiRealtime: 'openai_realtime',
  Rerank: 'rerank',
  Embedding: 'embedding',
  Task: 'task',
  MjProxy: 'mj_proxy',
} as const;

export type RelayFormat = (typeof RelayFormat)[keyof typeof RelayFormat];
