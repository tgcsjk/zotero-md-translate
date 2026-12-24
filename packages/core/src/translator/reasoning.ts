import type { LlmProviderId, ReasoningEffort } from '../types.js';
import { inferProviderFromBaseUrl } from './providers.js';

const REASONING_EFFORTS: ReadonlySet<string> = new Set([
  'auto',
  'minimal',
  'low',
  'medium',
  'high',
]);

export function isReasoningEffort(val: unknown): val is ReasoningEffort {
  return typeof val === 'string' && REASONING_EFFORTS.has(val);
}

export interface ResolveReasoningParams {
  provider?: LlmProviderId;
  baseUrl: string;
  model: string;
  effort: ReasoningEffort;
  supportsReasoning?: boolean;
  supportsMinimal?: boolean;
}

export interface ResolvedReasoningPayload {
  extraBody: Record<string, unknown>;
  omitTemperature: boolean;
  usedMinimalFallbackable?: boolean;
}

function isOpenAiReasoningSeries(modelLower: string): boolean {
  // Match o1, o3, o4 series (also handles OpenRouter prefixes like openai/o3-mini)
  const base = modelLower.includes('/') ? modelLower.split('/').pop()! : modelLower;
  return /^(?:o1|o3|o4)(?:$|[-_.:])/i.test(base);
}

function isGpt5Series(modelLower: string): boolean {
  const base = modelLower.includes('/') ? modelLower.split('/').pop()! : modelLower;
  return /^gpt-5(?:$|[-_.:])/i.test(base);
}

function isExplicitNonThinkingModel(modelLower: string): boolean {
  const base = modelLower.includes('/') ? modelLower.split('/').pop()! : modelLower;
  // Explicit thinking/hybrid markers override non-thinking families
  if (/thinking|reasoner|deepseek-r1|qwq|gpt-5|gpt-oss|gemini-2\.5|gemini-3|qwen3|glm-4\.[5-9]|glm-5|glm-z1|kimi-k2\.5|doubao-seed|doubao-1\.6|claude-3[.-]7|claude-(?:sonnet|opus|haiku)-4|claude-4|grok-3-mini/i.test(base)) {
    return false;
  }
  return /^(?:gpt-4o|gpt-4\.1|gpt-4-turbo|gpt-4(?:$|-0|-1)|gpt-3\.5|chatgpt-4o|gemini-1\.5|gemini-2\.0-flash|gemini-2\.0-pro|claude-3(?:$|[.-][05])|claude-2|qwen2|qwen1\.5|qwen-long|glm-4-(?:flash|air|plus|long|0520)|doubao-(?:pro|lite)|moonshot-v1|llama-?3|mistral-|mixtral-|gemma-[23])/i.test(
    base
  );
}

function isAlwaysOnThinkingModel(modelLower: string): boolean {
  const base = modelLower.includes('/') ? modelLower.split('/').pop()! : modelLower;
  return /^(?:qwq|deepseek-r1|glm-z1)/i.test(base) || /(?:^|[-_/])r1(?:$|[-_.])/i.test(base);
}

function isQwenHybridModel(modelLower: string): boolean {
  const base = modelLower.includes('/') ? modelLower.split('/').pop()! : modelLower;
  if (/^qwq/i.test(base)) return false;
  return /^(?:qwen3(?:\.\d+)?|qwen-plus|qwen-turbo|qwen-flash|qwen-max)/i.test(base);
}

function isZhipuHybridModel(modelLower: string): boolean {
  const base = modelLower.includes('/') ? modelLower.split('/').pop()! : modelLower;
  if (/^glm-z1/i.test(base)) return false;
  return /^glm-(?:4\.[5-9]|5)/i.test(base);
}

function isVolcengineHybridModel(modelLower: string): boolean {
  const base = modelLower.includes('/') ? modelLower.split('/').pop()! : modelLower;
  return /^(?:doubao-seed|doubao-1\.6|doubao-1\.5.*thinking|deepseek-v3[.-][12])/i.test(base);
}

function isClaudeThinkingCapable(modelLower: string): boolean {
  const base = modelLower.includes('/') ? modelLower.split('/').pop()! : modelLower;
  return /^(?:claude-3[.-]7|claude-(?:sonnet|opus|haiku)-4|claude-4)/i.test(base);
}

function isDeepSeekV3Hybrid(modelLower: string): boolean {
  const base = modelLower.includes('/') ? modelLower.split('/').pop()! : modelLower;
  return /^deepseek-v3[.-][12]/i.test(base);
}

function isKimiThinkingModel(modelLower: string): boolean {
  const base = modelLower.includes('/') ? modelLower.split('/').pop()! : modelLower;
  return /^kimi-k2\.5/i.test(base);
}

function isGptOssModel(modelLower: string): boolean {
  const base = modelLower.includes('/') ? modelLower.split('/').pop()! : modelLower;
  return /^gpt-oss/i.test(base);
}

function isGemini25Flash(modelLower: string): boolean {
  return /gemini-2\.5-flash/i.test(modelLower);
}

function isGemini25Pro(modelLower: string): boolean {
  return /gemini-2\.5-pro/i.test(modelLower);
}

function isGemini3Model(modelLower: string): boolean {
  return /gemini-3/i.test(modelLower);
}

function isGemini3Pro(modelLower: string): boolean {
  return /gemini-3.*pro/i.test(modelLower);
}

function thinkingBudgetForEffort(effort: ReasoningEffort): number | undefined {
  if (effort === 'low') return 1024;
  if (effort === 'medium') return 4096;
  return undefined;
}

export function resolveReasoningPayload(params: ResolveReasoningParams): ResolvedReasoningPayload {
  const modelLower = (params.model ?? '').trim().toLowerCase();
  const baseName = modelLower.includes('/') ? modelLower.split('/').pop()! : modelLower;
  const effectiveProvider =
    params.provider && params.provider !== 'custom'
      ? params.provider
      : inferProviderFromBaseUrl(params.baseUrl);

  const deepSeekEffort = effectiveProvider === 'deepseek' &&
    /^deepseek-(?:flash|v4(?:[.-]1)?-(?:flash|pro))(?:$|-)/.test(baseName);
  const claudeFixedTemp = effectiveProvider === 'anthropic' &&
    /^claude-(?:mythos|(?:opus-|sonnet-|haiku-)?(?:4[.-](?:[789]|\d{2,})|[5-9])(?:$|[.-]))/.test(baseName);
  const alwaysOmitTemp =
    deepSeekEffort || claudeFixedTemp || isOpenAiReasoningSeries(modelLower) ||
    (effectiveProvider === 'openai' && isGpt5Series(modelLower));

  if (params.effort === 'auto' || params.supportsReasoning === false) {
    return { extraBody: {}, omitTemperature: alwaysOmitTemp };
  }

  if (isExplicitNonThinkingModel(modelLower)) {
    return { extraBody: {}, omitTemperature: false };
  }

  const supportsMinimal = params.supportsMinimal !== false;
  const effort = params.effort;

  // --- OpenAI ---
  if (effectiveProvider === 'openai') {
    if (isGpt5Series(modelLower)) {
      const value = effort === 'minimal' ? (supportsMinimal ? 'minimal' : 'low') : effort;
      return {
        extraBody: { reasoning_effort: value },
        omitTemperature: true,
        usedMinimalFallbackable: effort === 'minimal' && supportsMinimal,
      };
    }
    if (isOpenAiReasoningSeries(modelLower)) {
      const value = effort === 'minimal' ? 'low' : effort;
      return {
        extraBody: { reasoning_effort: value },
        omitTemperature: true,
      };
    }
    return { extraBody: {}, omitTemperature: false };
  }

  // --- Google Gemini (OpenAI compatible) ---
  if (effectiveProvider === 'gemini') {
    if (isGemini25Flash(modelLower)) {
      const value = effort === 'minimal' ? (supportsMinimal ? 'none' : 'low') : effort;
      return {
        extraBody: { reasoning_effort: value },
        omitTemperature: false,
        usedMinimalFallbackable: effort === 'minimal' && supportsMinimal,
      };
    }
    if (isGemini25Pro(modelLower)) {
      const value = effort === 'minimal' ? 'low' : effort;
      return { extraBody: { reasoning_effort: value }, omitTemperature: false };
    }
    if (isGemini3Model(modelLower)) {
      const value =
        effort === 'minimal'
          ? isGemini3Pro(modelLower) || !supportsMinimal
            ? 'low'
            : 'minimal'
          : effort;
      return {
        extraBody: { reasoning_effort: value },
        omitTemperature: false,
        usedMinimalFallbackable: effort === 'minimal' && !isGemini3Pro(modelLower) && supportsMinimal,
      };
    }
    return { extraBody: {}, omitTemperature: false };
  }

  // --- Anthropic (OpenAI compatible) ---
  if (effectiveProvider === 'anthropic') {
    // Claude's OpenAI compatibility layer ignores reasoning_effort.
    return { extraBody: {}, omitTemperature: alwaysOmitTemp };
  }

  // --- DashScope / SiliconFlow ---
  if (effectiveProvider === 'dashscope' || effectiveProvider === 'siliconflow') {
    if (isAlwaysOnThinkingModel(modelLower)) {
      return { extraBody: {}, omitTemperature: false };
    }
    if (
      isQwenHybridModel(modelLower) ||
      isZhipuHybridModel(modelLower) ||
      isDeepSeekV3Hybrid(modelLower)
    ) {
      if (effort === 'minimal') {
        return { extraBody: { enable_thinking: false }, omitTemperature: false };
      }
      const budget = thinkingBudgetForEffort(effort);
      const extraBody: Record<string, unknown> = { enable_thinking: true };
      if (budget !== undefined) extraBody.thinking_budget = budget;
      return { extraBody, omitTemperature: false };
    }
    return { extraBody: {}, omitTemperature: false };
  }

  // --- Zhipu AI ---
  if (effectiveProvider === 'zhipu') {
    if (isZhipuHybridModel(modelLower)) {
      return {
        extraBody: { thinking: { type: effort === 'minimal' ? 'disabled' : 'enabled' } },
        omitTemperature: false,
      };
    }
    return { extraBody: {}, omitTemperature: false };
  }

  // --- Volcengine Ark ---
  if (effectiveProvider === 'volcengine') {
    if (isVolcengineHybridModel(modelLower)) {
      return {
        extraBody: { thinking: { type: effort === 'minimal' ? 'disabled' : 'enabled' } },
        omitTemperature: false,
      };
    }
    return { extraBody: {}, omitTemperature: false };
  }

  // --- DeepSeek ---
  if (effectiveProvider === 'deepseek') {
    if (deepSeekEffort) {
      return { extraBody: { reasoning_effort: effort === 'minimal' || effort === 'low' ? 'low' : 'high' }, omitTemperature: true };
    }
    if (baseName === 'deepseek-chat' || isDeepSeekV3Hybrid(modelLower)) {
      if (effort === 'minimal') {
        return { extraBody: {}, omitTemperature: false };
      }
      return { extraBody: { thinking: { type: 'enabled' } }, omitTemperature: false };
    }
    return { extraBody: {}, omitTemperature: false };
  }

  // --- Moonshot (Kimi) ---
  if (effectiveProvider === 'moonshot') {
    if (isKimiThinkingModel(modelLower)) {
      return {
        extraBody: { thinking: { type: effort === 'minimal' ? 'disabled' : 'enabled' } },
        omitTemperature: false,
      };
    }
    return { extraBody: {}, omitTemperature: false };
  }

  // --- OpenRouter ---
  if (effectiveProvider === 'openrouter') {
    const isKnownCapable =
      isGpt5Series(modelLower) ||
      isOpenAiReasoningSeries(modelLower) ||
      isGemini25Flash(modelLower) ||
      isGemini25Pro(modelLower) ||
      isGemini3Model(modelLower) ||
      isClaudeThinkingCapable(modelLower) ||
      isQwenHybridModel(modelLower) ||
      isZhipuHybridModel(modelLower) ||
      isDeepSeekV3Hybrid(modelLower) ||
      isKimiThinkingModel(modelLower) ||
      isGptOssModel(modelLower) ||
      isAlwaysOnThinkingModel(modelLower);
    if (!isKnownCapable) {
      return { extraBody: {}, omitTemperature: false };
    }
    const mapped =
      effort === 'minimal'
        ? supportsMinimal && (isGpt5Series(modelLower) || isGemini25Flash(modelLower) || isQwenHybridModel(modelLower))
          ? isGemini25Flash(modelLower) || isQwenHybridModel(modelLower)
            ? 'none'
            : 'minimal'
          : 'low'
        : effort;
    return {
      extraBody: { reasoning: { effort: mapped } },
      omitTemperature: isOpenAiReasoningSeries(modelLower) || isGpt5Series(modelLower),
      usedMinimalFallbackable: effort === 'minimal' && supportsMinimal && (mapped === 'minimal' || mapped === 'none'),
    };
  }

  // --- xAI ---
  if (effectiveProvider === 'xai') {
    if (/^grok-3-mini/i.test(baseName)) {
      const value = effort === 'high' ? 'high' : 'low';
      return { extraBody: { reasoning_effort: value }, omitTemperature: false };
    }
    return { extraBody: {}, omitTemperature: false };
  }

  // --- Groq ---
  if (effectiveProvider === 'groq') {
    if (/^qwen3/i.test(baseName)) {
      return {
        extraBody: { reasoning_effort: effort === 'minimal' ? 'none' : 'default' },
        omitTemperature: false,
      };
    }
    if (isGptOssModel(modelLower)) {
      const value = effort === 'minimal' ? 'low' : effort;
      return { extraBody: { reasoning_effort: value }, omitTemperature: false };
    }
    return { extraBody: {}, omitTemperature: false };
  }

  // --- Local services (Ollama / LM Studio / vLLM / llama.cpp) and Custom ---
  if (isGpt5Series(modelLower)) {
    const value = effort === 'minimal' ? (supportsMinimal ? 'minimal' : 'low') : effort;
    return {
      extraBody: { reasoning_effort: value },
      omitTemperature: true,
      usedMinimalFallbackable: effort === 'minimal' && supportsMinimal,
    };
  }
  if (isOpenAiReasoningSeries(modelLower)) {
    return {
      extraBody: { reasoning_effort: effort === 'minimal' ? 'low' : effort },
      omitTemperature: true,
    };
  }
  if (isGemini25Flash(modelLower)) {
    const value = effort === 'minimal' ? (supportsMinimal ? 'none' : 'low') : effort;
    return {
      extraBody: { reasoning_effort: value },
      omitTemperature: false,
      usedMinimalFallbackable: effort === 'minimal' && supportsMinimal,
    };
  }
  if (isGemini25Pro(modelLower)) {
    return {
      extraBody: { reasoning_effort: effort === 'minimal' ? 'low' : effort },
      omitTemperature: false,
    };
  }
  if (isGemini3Model(modelLower)) {
    const value =
      effort === 'minimal'
        ? isGemini3Pro(modelLower) || !supportsMinimal
          ? 'low'
          : 'minimal'
        : effort;
    return {
      extraBody: { reasoning_effort: value },
      omitTemperature: false,
      usedMinimalFallbackable: effort === 'minimal' && !isGemini3Pro(modelLower) && supportsMinimal,
    };
  }
  if (isGptOssModel(modelLower)) {
    return {
      extraBody: { reasoning_effort: effort === 'minimal' ? 'low' : effort },
      omitTemperature: false,
    };
  }
  if (isQwenHybridModel(modelLower) && !isAlwaysOnThinkingModel(modelLower)) {
    if (effort === 'minimal') {
      return { extraBody: { enable_thinking: false }, omitTemperature: false };
    }
    const budget = thinkingBudgetForEffort(effort);
    const extraBody: Record<string, unknown> = { enable_thinking: true };
    if (budget !== undefined) extraBody.thinking_budget = budget;
    return { extraBody, omitTemperature: false };
  }

  return { extraBody: {}, omitTemperature: false };
}

export type ReasoningRejectionKind =
  | 'minimal_unsupported'
  | 'reasoning_unsupported'
  | 'temperature_unsupported'
  | null;

export function classifyReasoningRejection(errorText: string): ReasoningRejectionKind {
  const text = (errorText ?? '').trim();
  if (!text) return null;

  if (/\btemperature\b/i.test(text) && /unsupported|not supported|only(?: the)? default|invalid|cannot|must be|does not support/i.test(text)) {
    return 'temperature_unsupported';
  }

  const mentionsReasoningParam =
    /\b(?:reasoning_effort|enable_thinking|thinking_budget|reasoning|thinking)\b/i.test(text);
  if (!mentionsReasoningParam) return null;

  // Value-level rejection for minimal/none (still supports low/medium/high)
  if (/\b(?:minimal|none)\b/i.test(text) && /invalid|unsupported|not supported|allowed|expected|must be|one of|enum|does not support/i.test(text)) {
    return 'minimal_unsupported';
  }

  // Whole-parameter rejection
  if (/unknown|unrecognized|unsupported|not supported|extra[ _]?(?:inputs?|fields?)|unexpected|not permitted|invalid|cannot|does not support|forbidden|not allowed|not available/i.test(text)) {
    return 'reasoning_unsupported';
  }

  return null;
}

/**
 * Strips `<think>...</think>` and `<thinking>...</thinking>` blocks emitted inline
 * by some reasoning models or proxies so braces inside thoughts never corrupt JSON parsing.
 */
export function stripThinkingTags(content: string): string {
  if (!content) return content;
  let cleaned = content.replace(/<(?:think|thinking)>[\s\S]*?<\/(?:think|thinking)>/gi, '');
  // If truncated mid-thought before a closing tag, drop from the unclosed opening tag onwards
  if (/^\s*<(?:think|thinking)>/i.test(cleaned)) {
    cleaned = cleaned.replace(/^\s*<(?:think|thinking)>[\s\S]*$/i, '');
  }
  return cleaned.trim();
}
