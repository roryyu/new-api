/**
 * The `common` package globals the gateway reads at request time.
 *
 * Go declares each of these as a package variable in `common/constants.go` or
 * `common/init.go` and assigns it during startup (`common.InitEnv`, the flag
 * parse, or an option write from the console). A TypeScript `const` cannot be
 * reassigned across modules, so each one is an object holding the value: reading
 * `debugEnabled.value` is `common.DebugEnabled`, and assigning it is Go's
 * `common.DebugEnabled = …`.
 *
 * The option-driven vars are set by the option layer (task #11); this module only
 * declares them and their startup defaults.
 */

/** `common.QuotaPerUnit` — quota points per US dollar (`common/constants.go:22`). */
export const quotaPerUnit = { value: 500 * 1000 };

export const MAX_TOKENS_LIMIT = 1_073_741_823;

/** `common.DebugEnabled` — `DEBUG=true`, which turns on debug lines and `.env` chatter. */
export const debugEnabled = { value: false };

/**
 * `common.LogDir` — the `--log-dir` flag, default `./logs` (`common/init.go:22`).
 * An empty value means the gateway logs to the console only, which is what Go's
 * `SetupLogger` checks before it opens a file.
 */
export const logDir = { value: './logs' };

/**
 * `common.UserStatusEnabled` (`common/constants.go:253`). A status, not a holder:
 * the gateway never reassigns it, and 0 means "the column was never set" rather
 * than any state, which is why the enabled value is 1.
 */
export const USER_STATUS_ENABLED = 1;

/** `common.UserStatusDisabled` (`common/constants.go:254`) — the banned state. */
export const USER_STATUS_DISABLED = 2;

/** `common/constants.go:258-262` — relay token states. */
export const TOKEN_STATUS_ENABLED = 1;
export const TOKEN_STATUS_DISABLED = 2;
export const TOKEN_STATUS_EXPIRED = 3;
export const TOKEN_STATUS_EXHAUSTED = 4;

/** `common/constants.go:271-275` and native relay channel types. */
export const CHANNEL_STATUS_UNKNOWN = 0;
export const CHANNEL_STATUS_ENABLED = 1;
export const CHANNEL_STATUS_MANUALLY_DISABLED = 2;
export const CHANNEL_STATUS_AUTO_DISABLED = 3;
export const CHANNEL_TYPE_OPENAI = 1;
export const CHANNEL_TYPE_MIDJOURNEY = 2;
export const CHANNEL_TYPE_MIDJOURNEY_PLUS = 5;
export const CHANNEL_TYPE_AZURE = 3;
export const CHANNEL_TYPE_OLLAMA = 4;
export const CHANNEL_TYPE_CUSTOM = 8;
export const CHANNEL_TYPE_AIPROXY = 10;
export const CHANNEL_TYPE_API2GPT = 12;
export const CHANNEL_TYPE_AIGC2D = 13;
export const CHANNEL_TYPE_360 = 19;
export const CHANNEL_TYPE_ANTHROPIC = 14;
export const CHANNEL_TYPE_ALI = 17;
export const CHANNEL_TYPE_LINGYIWANWU = 31;
export const CHANNEL_TYPE_GEMINI = 24;
export const CHANNEL_TYPE_MOONSHOT = 25;
export const CHANNEL_TYPE_ZHIPU_V4 = 26;
export const CHANNEL_TYPE_OPENROUTER = 20;
export const CHANNEL_TYPE_JINA = 38;
export const CHANNEL_TYPE_SILICONFLOW = 40;
export const CHANNEL_TYPE_VERTEX = 41;
export const CHANNEL_TYPE_DEEPSEEK = 43;
export const CHANNEL_TYPE_VOLCENGINE = 45;
export const CHANNEL_TYPE_BAIDU_V2 = 46;
export const CHANNEL_TYPE_XINFERENCE = 47;
export const CHANNEL_TYPE_XAI = 48;
export const CHANNEL_TYPE_SUBMODEL = 53;
export const CHANNEL_TYPE_CODEX = 57;
export const CHANNEL_TYPE_AWS = 33;
export const CHANNEL_TYPE_MINIMAX = 35;
export const CHANNEL_TYPE_SUNO_API = 36;
export const CHANNEL_TYPE_CLOUDFLARE = 39;
export const CHANNEL_TYPE_MOKA_AI = 44;
export const CHANNEL_TYPE_KLING = 50;
export const CHANNEL_TYPE_JIMENG = 51;
export const CHANNEL_TYPE_VIDU = 52;
export const CHANNEL_TYPE_DOUBAO_VIDEO = 54;
export const CHANNEL_TYPE_TASK_PLUGIN = 61;
export const CHANNEL_TYPE_TENCENT = 23;
export const CHANNEL_TYPE_ADVANCED_CUSTOM = 58;
export const CHANNEL_TYPE_SUB2API = 59;
export const CHANNEL_TYPE_NEWAPI = 60;
export const CHANNEL_TYPE_VLLM = 62;
export const CHANNEL_TYPE_SGLANG = 63;

export const channelSpecialBases: Readonly<Record<string, {
  claudeBaseUrl: string;
  openaiBaseUrl: string;
}>> = {
  'glm-coding-plan': {
    claudeBaseUrl: 'https://open.bigmodel.cn/api/anthropic',
    openaiBaseUrl: 'https://open.bigmodel.cn/api/coding/paas/v4',
  },
  'glm-coding-plan-international': {
    claudeBaseUrl: 'https://api.z.ai/api/anthropic',
    openaiBaseUrl: 'https://api.z.ai/api/coding/paas/v4',
  },
  'kimi-coding-plan': {
    claudeBaseUrl: 'https://api.kimi.com/coding',
    openaiBaseUrl: 'https://api.kimi.com/coding/v1',
  },
  'doubao-coding-plan': {
    claudeBaseUrl: 'https://ark.cn-beijing.volces.com/api/coding',
    openaiBaseUrl: 'https://ark.cn-beijing.volces.com/api/coding/v3',
  },
};

export const ADVANCED_CUSTOM_CHANNEL_TYPES = [
  CHANNEL_TYPE_ADVANCED_CUSTOM,
  CHANNEL_TYPE_VLLM,
  CHANNEL_TYPE_SGLANG,
] as const;

export function isAdvancedCustomChannel(channelType: number): boolean {
  return (ADVANCED_CUSTOM_CHANNEL_TYPES as readonly number[]).includes(channelType);
}

const CHANNEL_BASE_URLS: Readonly<Record<number, string>> = {
  1: 'https://api.openai.com',
  2: 'https://oa.api2d.net',
  4: 'http://localhost:11434',
  5: 'https://api.openai-sb.com',
  6: 'https://api.openaimax.com',
  7: 'https://api.ohmygpt.com',
  9: 'https://api.caipacity.com',
  10: 'https://api.aiproxy.io',
  12: 'https://api.api2gpt.com',
  13: 'https://api.aigc2d.com',
  14: 'https://api.anthropic.com',
  15: 'https://aip.baidubce.com',
  16: 'https://open.bigmodel.cn',
  17: 'https://dashscope.aliyuncs.com',
  19: 'https://api.360.cn',
  20: 'https://openrouter.ai/api',
  21: 'https://api.aiproxy.io',
  22: 'https://fastgpt.run/api/openapi',
  23: 'https://hunyuan.tencentcloudapi.com',
  24: 'https://generativelanguage.googleapis.com',
  25: 'https://api.moonshot.cn',
  26: 'https://open.bigmodel.cn',
  27: 'https://api.perplexity.ai',
  31: 'https://api.lingyiwanwu.com',
  34: 'https://api.cohere.ai',
  35: 'https://api.minimax.chat',
  37: 'https://api.dify.ai',
  38: 'https://api.jina.ai',
  39: 'https://api.cloudflare.com',
  40: 'https://api.siliconflow.cn',
  42: 'https://api.mistral.ai',
  43: 'https://api.deepseek.com',
  44: 'https://api.moka.ai',
  45: 'https://ark.cn-beijing.volces.com',
  46: 'https://qianfan.baidubce.com',
  48: 'https://api.x.ai',
  49: 'https://api.coze.cn',
  50: 'https://api.klingai.com',
  51: 'https://visual.volcengineapi.com',
  52: 'https://api.vidu.cn',
  53: 'https://llm.submodel.ai',
  54: 'https://ark.cn-beijing.volces.com',
  55: 'https://api.openai.com',
  56: 'https://api.replicate.com',
  57: 'https://chatgpt.com',
};

export function getChannelBaseURL(channelType: number): string {
  return CHANNEL_BASE_URLS[channelType] ?? '';
}

export const DEEPSEEK_SEARCH_MODEL = 'deepseek-search';
export const DEEPSEEK_FETCH_MODEL = 'deepseek-fetch';

/** `common/constants.go:201-206` — the four roles a user row may carry. */
export const ROLE_GUEST_USER = 0;
export const ROLE_COMMON_USER = 1;
export const ROLE_ADMIN_USER = 10;
export const ROLE_ROOT_USER = 100;

/**
 * `common.IsValidateRole`. The middleware refuses an account whose role is none
 * of these, because a role outside the list has no defined privilege floor and
 * every `role >= minRole` comparison would be meaningless.
 */
export function isValidRole(role: number): boolean {
  return (
    role === ROLE_GUEST_USER ||
    role === ROLE_COMMON_USER ||
    role === ROLE_ADMIN_USER ||
    role === ROLE_ROOT_USER
  );
}
