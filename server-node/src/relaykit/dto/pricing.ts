/**
 * `relaykit/dto/pricing.go` — the model-list entries the gateway publishes.
 *
 * Each provider's list endpoint has its own shape, and the model-plaza page
 * reads the OpenAI one, which is the only one that names the endpoint types a
 * model can be reached through. The Gemini entry keeps every field as `any`
 * because the upstream sends values this server never inspects.
 *
 * The three tables below reproduce each struct's tags for `marshalDto`, because
 * these entries are serialized straight into a client response: an untyped
 * `supported_endpoint_types` would let `undefined` vanish from the list JSON
 * instead of arriving as the `null` Go writes (go:11), and `owned_by` has no
 * `omitempty` to hide an unset owner (go:10).
 */

import { marshalDto, type DtoField } from './marshal';

/** `dto.OpenAIModels`. */
export interface OpenAiModel {
  id: string;
  object: string;
  created: number;
  ownedBy: string;
  supportedEndpointTypes: string[] | null;
}

const OPENAI_MODEL_FIELDS: readonly DtoField[] = [
  { key: 'id', field: 'id', omit: 'value' },
  { key: 'object', field: 'object', omit: 'value' },
  { key: 'created', field: 'created', omit: 'value' },
  { key: 'owned_by', field: 'ownedBy', omit: 'value' },
  // Go marshals a nil []EndpointType as null; an empty one as [].
  { key: 'supported_endpoint_types', field: 'supportedEndpointTypes', omit: 'list' },
];

/** `dto.AnthropicModel`. */
export interface AnthropicModel {
  id: string;
  createdAt: string;
  displayName: string;
  type: string;
}

const ANTHROPIC_MODEL_FIELDS: readonly DtoField[] = [
  { key: 'id', field: 'id', omit: 'value' },
  { key: 'created_at', field: 'createdAt', omit: 'value' },
  { key: 'display_name', field: 'displayName', omit: 'value' },
  { key: 'type', field: 'type', omit: 'value' },
];

/** `dto.GeminiModel` — Go declares each field `any`; the upstream types them. */
export interface GeminiModel {
  name?: unknown;
  baseModelId?: unknown;
  version?: unknown;
  displayName?: unknown;
  description?: unknown;
  inputTokenLimit?: unknown;
  outputTokenLimit?: unknown;
  supportedGenerationMethods?: unknown[];
  thinking?: unknown;
  temperature?: unknown;
  maxTemperature?: unknown;
  topP?: unknown;
  topK?: unknown;
}

// Every field is `any` with no omitempty (go:21-35), so each one is written even
// when the gateway left it unset, and a null the upstream sent survives verbatim.
const GEMINI_MODEL_FIELDS: readonly DtoField[] = [
  { key: 'name', field: 'name', omit: 'required' },
  { key: 'baseModelId', field: 'baseModelId', omit: 'required' },
  { key: 'version', field: 'version', omit: 'required' },
  { key: 'displayName', field: 'displayName', omit: 'required' },
  { key: 'description', field: 'description', omit: 'required' },
  { key: 'inputTokenLimit', field: 'inputTokenLimit', omit: 'required' },
  { key: 'outputTokenLimit', field: 'outputTokenLimit', omit: 'required' },
  { key: 'supportedGenerationMethods', field: 'supportedGenerationMethods', omit: 'list' },
  { key: 'thinking', field: 'thinking', omit: 'required' },
  { key: 'temperature', field: 'temperature', omit: 'required' },
  { key: 'maxTemperature', field: 'maxTemperature', omit: 'required' },
  { key: 'topP', field: 'topP', omit: 'required' },
  { key: 'topK', field: 'topK', omit: 'required' },
];

/** The `/v1/models` JSON for one model (`controller/model.go:178-194`). */
export function marshalOpenAiModel(model: OpenAiModel): Record<string, unknown> {
  return marshalDto(OPENAI_MODEL_FIELDS, model as unknown as Record<string, unknown>);
}

/** The Anthropic-shaped `/v1/models` JSON for one model (`controller/model.go:291-298`). */
export function marshalAnthropicModel(model: AnthropicModel): Record<string, unknown> {
  return marshalDto(ANTHROPIC_MODEL_FIELDS, model as unknown as Record<string, unknown>);
}

/** The Gemini-shaped `/v1/models` JSON for one model (`controller/model.go:313-318`). */
export function marshalGeminiModel(model: GeminiModel): Record<string, unknown> {
  return marshalDto(GEMINI_MODEL_FIELDS, model as unknown as Record<string, unknown>);
}
