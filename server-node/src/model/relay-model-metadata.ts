import { isAdvancedCustomChannel } from '../common/constants';
import { unmarshal } from '../common/json';
import { parseChannelOtherSettings } from '../relaykit/dto/channel-settings';
import { EndpointType, type EndpointType as EndpointTypeName } from '../relaykit/types/endpoint-type';

const CHANNEL_OWNER_NAMES: Readonly<Record<number, string>> = {
  1: 'openai',
  4: 'ollama',
  11: 'google palm',
  14: 'claude',
  15: 'baidu',
  16: 'zhipu',
  17: 'ali',
  18: 'xunfei',
  20: 'openrouter',
  23: 'tencent',
  24: 'google gemini',
  25: 'moonshot',
  26: 'zhipu_4v',
  27: 'perplexity',
  33: 'aws',
  34: 'cohere',
  35: 'minimax',
  37: 'dify',
  38: 'jina',
  39: 'cloudflare',
  40: 'siliconflow',
  41: 'vertex-ai',
  42: 'mistral',
  43: 'deepseek',
  44: 'mokaai',
  45: 'volcengine',
  46: 'volcengine',
  47: 'xinference',
  48: 'xai',
  49: 'coze',
  51: 'jimeng',
  53: 'submodel',
  56: 'replicate',
  57: 'codex',
  58: 'advanced_custom',
  59: 'sub2api',
  60: 'newapi',
  62: 'advanced_custom',
  63: 'advanced_custom',
};

const CHANNEL_TYPE_NAMES: Readonly<Record<number, string>> = {
  0: 'unknown',
  2: 'midjourney',
  3: 'azure',
  5: 'midjourneyplus',
  6: 'openaimax',
  7: 'ohmygpt',
  8: 'custom',
  9: 'ails',
  10: 'aiproxy',
  12: 'api2gpt',
  13: 'aigc2d',
  19: '360',
  21: 'aiproxylibrary',
  22: 'fastgpt',
  31: 'lingyiwanwu',
  36: 'sunoapi',
  50: 'kling',
  52: 'vidu',
  54: 'doubao',
  55: 'sora',
  61: 'task plugin',
};

const RESPONSES_ONLY_MODELS = ['o3-pro', 'o3-deep-research', 'o4-mini-deep-research'];
const IMAGE_MODEL_RULES = [
  'dall-e-3',
  'dall-e-2',
  'prefix:dall-e',
  'gpt-image-',
  'qwen-image',
  'z-image',
  'wan2.7-image-pro',
  'wan2.7-image',
  'wan2.6-image',
  'wan2.6-t2i',
  'wan2.5-t2i-preview',
  'wan2.2-t2i-flash',
  'wan2.2-t2i-plus',
  'wanx2.1-t2i-turbo',
  'wanx2.1-t2i-plus',
  'wanx2.0-t2i-turbo',
  'prefix:imagen-',
  'flux-',
  'flux.1-',
];

export function channelOwnerName(channelType: number): string {
  return CHANNEL_OWNER_NAMES[channelType] ?? CHANNEL_TYPE_NAMES[channelType] ?? 'unknown';
}

export function nativeEndpointTypes(channelType: number, model: string): EndpointTypeName[] {
  if (model === 'deepseek-search') return [EndpointType.DeepSeekToolsSearch];
  if (model === 'deepseek-fetch') return [EndpointType.DeepSeekToolsFetch];

  let endpoints: EndpointTypeName[];
  switch (channelType) {
    case 38:
      endpoints = [EndpointType.JinaRerank];
      break;
    case 14:
    case 33:
      endpoints = [EndpointType.Anthropic, EndpointType.OpenAi];
      break;
    case 24:
    case 41:
      endpoints = [EndpointType.Gemini, EndpointType.OpenAi];
      break;
    case 20:
      endpoints = [EndpointType.OpenAi];
      break;
    case 48:
      endpoints = [EndpointType.OpenAi, EndpointType.OpenAiResponse];
      break;
    case 43:
      endpoints = [EndpointType.OpenAi, EndpointType.OpenAiResponse, EndpointType.Anthropic];
      break;
    case 62:
      endpoints = [EndpointType.OpenAi, EndpointType.OpenAiResponse, EndpointType.Embeddings, EndpointType.Anthropic];
      break;
    case 63:
      endpoints = [
        EndpointType.OpenAi,
        EndpointType.OpenAiResponse,
        EndpointType.Embeddings,
        EndpointType.Anthropic,
        EndpointType.JinaRerank,
      ];
      break;
    case 55:
      endpoints = [EndpointType.OpenAiVideo];
      break;
    case 59:
    case 60:
      endpoints = [
        EndpointType.OpenAi,
        EndpointType.OpenAiResponse,
        EndpointType.OpenAiResponseCompact,
        EndpointType.Anthropic,
        EndpointType.Gemini,
        EndpointType.OpenAiAlphaSearch,
      ];
      break;
    case 57:
      endpoints = [
        EndpointType.OpenAiResponse,
        EndpointType.OpenAiResponseCompact,
        EndpointType.OpenAiAlphaSearch,
      ];
      break;
    default:
      endpoints = RESPONSES_ONLY_MODELS.some((rule) => model.includes(rule))
        ? [EndpointType.OpenAiResponse]
        : [EndpointType.OpenAi];
  }
  return isImageGenerationModel(model) ? [EndpointType.ImageGeneration, ...endpoints] : endpoints;
}

export function endpointTypesForChannel(
  channelType: number,
  settings: string,
  model: string,
): EndpointTypeName[] {
  if (!isAdvancedCustomChannel(channelType)) return nativeEndpointTypes(channelType, model);
  try {
    const other = parseChannelOtherSettings(unmarshal(settings));
    if (other.advanced_custom !== undefined) {
      return other.advanced_custom.supportedEndpointTypesForModel(model);
    }
  } catch {
    return nativeEndpointTypes(channelType, model);
  }
  return nativeEndpointTypes(channelType, model);
}

function isImageGenerationModel(model: string): boolean {
  const name = model.toLowerCase();
  return IMAGE_MODEL_RULES.some((rule) => {
    if (rule.startsWith('prefix:')) return name.startsWith(rule.slice('prefix:'.length));
    return name.includes(rule);
  });
}
