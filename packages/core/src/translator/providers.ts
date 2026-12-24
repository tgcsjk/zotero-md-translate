import type { LlmProviderId, LlmProviderPreset } from '../types.js';

export const LLM_PROVIDER_PRESETS: readonly LlmProviderPreset[] = [
  // International providers
  {
    id: 'openai',
    name: 'OpenAI',
    category: 'international',
    defaultBaseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-4o-mini',
    modelPlaceholder: 'gpt-4o-mini / gpt-5-mini / o4-mini',
    requiresApiKey: true,
    apiKeyPlaceholder: 'sk-...',
  },
  {
    id: 'gemini',
    name: 'Google Gemini',
    category: 'international',
    defaultBaseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    defaultModel: 'gemini-2.5-flash',
    modelPlaceholder: 'gemini-2.5-flash / gemini-2.5-pro / gemini-3-flash-preview',
    requiresApiKey: true,
    apiKeyPlaceholder: 'AIza...',
  },
  {
    id: 'anthropic',
    name: 'Anthropic Claude',
    category: 'international',
    defaultBaseUrl: 'https://api.anthropic.com/v1',
    defaultModel: 'claude-sonnet-4-5',
    modelPlaceholder: 'claude-sonnet-4-5 / claude-haiku-4-5',
    requiresApiKey: true,
    apiKeyPlaceholder: 'sk-ant-...',
    note: '使用 Anthropic 的 OpenAI 兼容接口端点。',
  },
  {
    id: 'openrouter',
    name: 'OpenRouter',
    category: 'international',
    defaultBaseUrl: 'https://openrouter.ai/api/v1',
    defaultModel: 'openai/gpt-4o-mini',
    modelPlaceholder: 'openai/gpt-4o-mini / google/gemini-2.5-flash / anthropic/claude-sonnet-4.5',
    requiresApiKey: true,
    apiKeyPlaceholder: 'sk-or-...',
  },
  {
    id: 'xai',
    name: 'xAI Grok',
    category: 'international',
    defaultBaseUrl: 'https://api.x.ai/v1',
    defaultModel: 'grok-3-mini',
    modelPlaceholder: 'grok-3-mini / grok-3 / grok-4',
    requiresApiKey: true,
    apiKeyPlaceholder: 'xai-...',
  },
  {
    id: 'groq',
    name: 'Groq',
    category: 'international',
    defaultBaseUrl: 'https://api.groq.com/openai/v1',
    defaultModel: 'llama-3.3-70b-versatile',
    modelPlaceholder: 'llama-3.3-70b-versatile / qwen/qwen3-32b / openai/gpt-oss-120b',
    requiresApiKey: true,
    apiKeyPlaceholder: 'gsk_...',
  },

  // Domestic providers
  {
    id: 'deepseek',
    name: 'DeepSeek',
    category: 'domestic',
    defaultBaseUrl: 'https://api.deepseek.com/v1',
    defaultModel: 'deepseek-chat',
    modelPlaceholder: 'deepseek-flash / deepseek-v4-pro / deepseek-chat / deepseek-reasoner',
    requiresApiKey: true,
    apiKeyPlaceholder: 'sk-...',
  },
  {
    id: 'dashscope',
    name: '阿里云百炼（通义千问）',
    category: 'domestic',
    defaultBaseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    defaultModel: 'qwen-plus',
    modelPlaceholder: 'qwen-plus / qwen-turbo / qwen3-235b-a22b / qwq-plus',
    requiresApiKey: true,
    apiKeyPlaceholder: 'sk-...',
  },
  {
    id: 'volcengine',
    name: '火山引擎方舟（豆包）',
    category: 'domestic',
    defaultBaseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
    defaultModel: 'doubao-seed-1-6',
    modelPlaceholder: 'doubao-seed-1-6 / ep-xxxxxxxx（接入点 ID）',
    requiresApiKey: true,
    apiKeyPlaceholder: '填写方舟 API Key',
  },
  {
    id: 'zhipu',
    name: '智谱 AI（GLM）',
    category: 'domestic',
    defaultBaseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    defaultModel: 'glm-4.5-air',
    modelPlaceholder: 'glm-4.5-air / glm-4.5 / glm-4-flash',
    requiresApiKey: true,
    apiKeyPlaceholder: '填写智谱 API Key',
  },
  {
    id: 'moonshot',
    name: '月之暗面（Kimi）',
    category: 'domestic',
    defaultBaseUrl: 'https://api.moonshot.cn/v1',
    defaultModel: 'kimi-k2-0905-preview',
    modelPlaceholder: 'kimi-k2-0905-preview / kimi-k2.5 / moonshot-v1-32k',
    requiresApiKey: true,
    apiKeyPlaceholder: 'sk-...',
  },
  {
    id: 'siliconflow',
    name: '硅基流动（SiliconFlow）',
    category: 'domestic',
    defaultBaseUrl: 'https://api.siliconflow.cn/v1',
    defaultModel: 'deepseek-ai/DeepSeek-V3',
    modelPlaceholder: 'deepseek-ai/DeepSeek-V3 / Qwen/Qwen3-32B / Pro/deepseek-ai/DeepSeek-R1',
    requiresApiKey: true,
    apiKeyPlaceholder: 'sk-...',
  },
  {
    id: 'minimax',
    name: 'MiniMax',
    category: 'domestic',
    defaultBaseUrl: 'https://api.minimaxi.com/v1',
    defaultModel: 'MiniMax-Text-01',
    modelPlaceholder: 'MiniMax-Text-01 / MiniMax-M1 / MiniMax-M2',
    requiresApiKey: true,
    apiKeyPlaceholder: '填写 MiniMax API Key',
  },

  // Local services
  {
    id: 'ollama',
    name: 'Ollama（本地）',
    category: 'local',
    defaultBaseUrl: 'http://127.0.0.1:11434/v1',
    defaultModel: 'qwen3:8b',
    modelPlaceholder: 'qwen3:8b / qwen2.5:14b / gemma3:12b',
    requiresApiKey: false,
    apiKeyPlaceholder: '本地服务可留空',
    note: '本地服务无需 API Key；使用 127.0.0.1 避免 Windows 下 IPv6 解析延迟。',
  },
  {
    id: 'lmstudio',
    name: 'LM Studio（本地）',
    category: 'local',
    defaultBaseUrl: 'http://127.0.0.1:1234/v1',
    defaultModel: 'qwen2.5-14b-instruct',
    modelPlaceholder: '填写 LM Studio 中已加载的模型标识',
    requiresApiKey: false,
    apiKeyPlaceholder: '本地服务可留空',
    note: '请先在 LM Studio 中启动 Local Server。',
  },
  {
    id: 'local-openai',
    name: 'vLLM / llama.cpp（本地）',
    category: 'local',
    defaultBaseUrl: 'http://127.0.0.1:8000/v1',
    defaultModel: '',
    modelPlaceholder: '填写本地服务端提供的模型名称',
    requiresApiKey: false,
    apiKeyPlaceholder: '本地服务可留空',
    note: '适用于 vLLM、llama.cpp server、SGLang 等本地 OpenAI 兼容服务。',
  },

  // Custom
  {
    id: 'custom',
    name: '自定义（Custom OpenAI 兼容）',
    category: 'custom',
    defaultBaseUrl: '',
    defaultModel: '',
    modelPlaceholder: '填写服务端支持的模型名称',
    requiresApiKey: false,
    apiKeyPlaceholder: '按需填写 API Key（中转站或免鉴权服务可留空）',
    note: '可填入任意兼容 OpenAI Chat Completions 协议的代理或自建地址。',
  },
] as const;

const PRESET_BY_ID: ReadonlyMap<LlmProviderId, LlmProviderPreset> = new Map(
  LLM_PROVIDER_PRESETS.map((preset) => [preset.id, preset])
);

export function isLlmProviderId(val: unknown): val is LlmProviderId {
  return typeof val === 'string' && PRESET_BY_ID.has(val as LlmProviderId);
}

export function getProviderPreset(id: LlmProviderId): LlmProviderPreset {
  return PRESET_BY_ID.get(id) ?? PRESET_BY_ID.get('custom')!;
}

/**
 * Normalizes an OpenAI-compatible base URL for reliable preset comparison:
 * - trims whitespace and trailing slashes
 * - strips trailing `/chat/completions`
 * - lowercases scheme/host and maps `localhost` to `127.0.0.1`
 */
export function normalizeProviderBaseUrl(rawUrl: string): string {
  let cleaned = (rawUrl ?? '').trim().replace(/\/+$/, '');
  if (!cleaned) return '';
  cleaned = cleaned.replace(/\/chat\/completions$/i, '').replace(/\/+$/, '');
  cleaned = cleaned.replace(/^(https?):\/\/([^/?#]+)/i, (_m, scheme: string, authority: string) => {
    const lowerHost = authority.toLowerCase();
    const mappedHost = lowerHost.replace(/^localhost(?=[:]|$)/, '127.0.0.1');
    return `${scheme.toLowerCase()}://${mappedHost}`;
  });
  return cleaned;
}

export function inferProviderFromBaseUrl(rawUrl: string): LlmProviderId {
  const norm = normalizeProviderBaseUrl(rawUrl);
  if (!norm) return 'custom';

  for (const preset of LLM_PROVIDER_PRESETS) {
    if (!preset.defaultBaseUrl) continue;
    if (norm === normalizeProviderBaseUrl(preset.defaultBaseUrl)) {
      return preset.id;
    }
  }

  // Known alternate URL shapes
  if (norm === 'https://api.deepseek.com') return 'deepseek';
  if (norm === 'https://api.minimax.chat/v1' || norm === 'https://api.minimax.io/v1') return 'minimax';
  if (/^https:\/\/ark\.[a-z0-9-]+\.volces\.com\/api\/v3$/i.test(norm)) return 'volcengine';
  if (norm === 'https://generativelanguage.googleapis.com/v1beta/openai/v1') return 'gemini';
  if (norm === 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1') return 'dashscope';
  if (norm === 'https://api.siliconflow.com/v1') return 'siliconflow';
  if (norm === 'https://api.moonshot.ai/v1') return 'moonshot';
  if (/^http:\/\/127\.0\.0\.1:11434(?:\/v1)?$/i.test(norm)) return 'ollama';
  if (/^http:\/\/127\.0\.0\.1:1234(?:\/v1)?$/i.test(norm)) return 'lmstudio';
  if (/^http:\/\/127\.0\.0\.1:8000(?:\/v1)?$/i.test(norm)) return 'local-openai';

  return 'custom';
}

export function isLocalLlmUrl(rawUrl: string): boolean {
  const trimmed = (rawUrl ?? '').trim();
  if (!trimmed) return false;
  return /^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0)(?:[:/]|$)/i.test(trimmed);
}

export function providerRequiresApiKey(provider: LlmProviderId, baseUrl: string): boolean {
  if (isLocalLlmUrl(baseUrl)) return false;
  if (provider === 'custom') return false;
  return getProviderPreset(provider).requiresApiKey;
}
