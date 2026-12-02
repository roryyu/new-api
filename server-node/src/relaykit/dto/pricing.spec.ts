/**
 * `relaykit/dto/pricing.go` — the three model-list entry shapes, pinned through
 * the JSON a client actually receives.
 *
 * `OpenAIModels` (go:6-12) carries no `omitempty` anywhere, so `owned_by` is
 * written even when empty and an unpopulated `supported_endpoint_types` reaches
 * the client as `null` rather than disappearing with an `undefined`. The plaza
 * page reads that list to decide which protocol buttons a model offers.
 *
 * `GeminiModel` declares all thirteen fields `any` with no `omitempty`
 * (go:21-35), so every key is present in the response even though
 * `controller/model.go:313-318` fills only two of them. `AnthropicModel`
 * (go:14-19) is filled from the OpenAI entry at `controller/model.go:291-298`,
 * where `created_at` is the same Unix seconds rendered as RFC3339 UTC.
 */

import {
  marshalAnthropicModel,
  marshalGeminiModel,
  marshalOpenAiModel,
  type AnthropicModel,
  type GeminiModel,
  type OpenAiModel,
} from './pricing';
import { EndpointType } from '../types/endpoint-type';

describe('the OpenAI-shaped model list entry', () => {
  // controller/model.go:183-187 builds a custom-model entry with these four values,
  // and :192 fills the endpoint types from the ability table.
  const entries: Array<{ name: string; model: OpenAiModel; expected: Record<string, unknown> }> = [
    {
      name: 'a reachable model lists its endpoint types',
      model: {
        id: 'gemini-2.5-flash',
        object: 'model',
        created: 1626777600,
        ownedBy: 'custom',
        supportedEndpointTypes: [EndpointType.OpenAi, EndpointType.Gemini],
      },
      expected: {
        id: 'gemini-2.5-flash',
        object: 'model',
        created: 1626777600,
        owned_by: 'custom',
        supported_endpoint_types: ['openai', 'gemini'],
      },
    },
    {
      name: 'an empty endpoint list still serializes as an empty array',
      model: {
        id: 'gpt-4o',
        object: 'model',
        created: 1626777600,
        ownedBy: 'openai',
        supportedEndpointTypes: [],
      },
      expected: {
        id: 'gpt-4o',
        object: 'model',
        created: 1626777600,
        owned_by: 'openai',
        supported_endpoint_types: [],
      },
    },
    {
      name: 'a nil endpoint list marshals as null rather than disappearing',
      // controller/model.go:192 assigns whatever GetModelSupportEndpointTypes returns;
      // an unpopulated entry leaves it at Go's nil slice.
      model: { id: 'unknown-model', object: 'model', created: 0, ownedBy: '' } as OpenAiModel,
      expected: {
        id: 'unknown-model',
        object: 'model',
        created: 0,
        owned_by: '',
        supported_endpoint_types: null,
      },
    },
  ];

  it.each(entries)('$name', ({ model, expected }) => {
    expect(marshalOpenAiModel(model)).toEqual(expected);
  });
});

describe('the Anthropic-shaped model list entry', () => {
  // controller/model.go:293-298 maps the OpenAI entry onto these four keys, where
  // created_at is Go's time.Unix(created, 0).UTC().Format(time.RFC3339).
  it('renames created into an RFC3339 created_at', () => {
    const createdAt = new Date(1626777600 * 1000).toISOString().replace('.000Z', 'Z');
    const entry: AnthropicModel = {
      id: 'claude-sonnet-4',
      createdAt,
      displayName: 'claude-sonnet-4',
      type: 'model',
    };
    expect(marshalAnthropicModel(entry)).toEqual({
      id: 'claude-sonnet-4',
      created_at: '2021-07-20T10:40:00Z',
      display_name: 'claude-sonnet-4',
      type: 'model',
    });
  });
});

describe('the Gemini-shaped model list entry', () => {
  // controller/model.go:315-318 sets only Name and DisplayName; the other eleven
  // stay nil interfaces, which encoding/json writes as null because the tags carry
  // no omitempty (pricing.go:21-35).
  it('writes all thirteen declared keys for a gateway-built entry', () => {
    const entry: GeminiModel = { name: 'gemini-2.5-pro', displayName: 'gemini-2.5-pro' };
    expect(marshalGeminiModel(entry)).toEqual({
      name: 'gemini-2.5-pro',
      baseModelId: null,
      version: null,
      displayName: 'gemini-2.5-pro',
      description: null,
      inputTokenLimit: null,
      outputTokenLimit: null,
      supportedGenerationMethods: null,
      thinking: null,
      temperature: null,
      maxTemperature: null,
      topP: null,
      topK: null,
    });
  });

  it('keeps the upstream values it never inspects', () => {
    const entry: GeminiModel = {
      name: 'models/gemini-2.5-flash',
      inputTokenLimit: 1048576,
      supportedGenerationMethods: ['generateContent', 'streamGenerateContent'],
      temperature: null,
      thinking: { includeThoughts: true, thinkingBudget: 128 },
    };
    expect(marshalGeminiModel(entry)).toMatchObject({
      name: 'models/gemini-2.5-flash',
      inputTokenLimit: 1048576,
      supportedGenerationMethods: ['generateContent', 'streamGenerateContent'],
      temperature: null,
      thinking: { includeThoughts: true, thinkingBudget: 128 },
    });
  });
});
