import { describe, expect, it } from 'vitest';
import {
  classifyReasoningRejection,
  getProviderPreset,
  inferProviderFromBaseUrl,
  isLocalLlmUrl,
  LLM_PROVIDER_PRESETS,
  normalizeProviderBaseUrl,
  OpenAITranslator,
  providerRequiresApiKey,
  resolveReasoningPayload,
  stripThinkingTags,
  type HttpFetch,
  type SourceBlock,
} from '../src/index.js';

function makeJsonResponse(content: string, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? 'OK' : 'Error',
    headers: { get: (name: string) => (name.toLowerCase() === 'content-type' ? 'application/json' : null) },
    async json() {
      return { choices: [{ finish_reason: 'stop', message: { content } }] };
    },
    async text() {
      return content;
    },
    async arrayBuffer() {
      return new ArrayBuffer(0);
    },
  };
}

describe('LLM provider presets', () => {
  it('includes 17 presets across international, domestic, local, and custom categories', () => {
    expect(LLM_PROVIDER_PRESETS).toHaveLength(17);
    const categories = new Set(LLM_PROVIDER_PRESETS.map((p) => p.category));
    expect(categories).toEqual(new Set(['international', 'domestic', 'local', 'custom']));

    for (const preset of LLM_PROVIDER_PRESETS) {
      if (preset.defaultBaseUrl) {
        expect(inferProviderFromBaseUrl(preset.defaultBaseUrl)).toBe(preset.id);
      }
      expect(getProviderPreset(preset.id).id).toBe(preset.id);
    }
  });

  it('normalizes URLs and handles alternate endpoints & local detection', () => {
    expect(normalizeProviderBaseUrl('https://api.deepseek.com/v1/chat/completions/')).toBe(
      'https://api.deepseek.com/v1'
    );
    expect(normalizeProviderBaseUrl('http://localhost:11434/v1')).toBe('http://127.0.0.1:11434/v1');
    expect(inferProviderFromBaseUrl('http://localhost:11434/v1')).toBe('ollama');
    expect(inferProviderFromBaseUrl('https://api.deepseek.com')).toBe('deepseek');
    expect(inferProviderFromBaseUrl('https://api.minimax.chat/v1')).toBe('minimax');
    expect(inferProviderFromBaseUrl('https://ark.cn-shanghai.volces.com/api/v3')).toBe('volcengine');
    expect(inferProviderFromBaseUrl('https://my-proxy.example.com/v1')).toBe('custom');

    expect(isLocalLlmUrl('http://127.0.0.1:11434/v1')).toBe(true);
    expect(isLocalLlmUrl('http://localhost:1234/v1')).toBe(true);
    expect(isLocalLlmUrl('http://[::1]:8000/v1')).toBe(true);
    expect(isLocalLlmUrl('https://api.openai.com/v1')).toBe(false);

    expect(providerRequiresApiKey('openai', 'https://api.openai.com/v1')).toBe(true);
    expect(providerRequiresApiKey('ollama', 'http://127.0.0.1:11434/v1')).toBe(false);
    expect(providerRequiresApiKey('custom', 'https://relay.example.com/v1')).toBe(false);
    expect(providerRequiresApiKey('openai', 'http://127.0.0.1:9999/v1')).toBe(false);
  });
});

describe('reasoning effort compatibility', () => {
  it('never attaches reasoning fields to non-thinking or unknown custom models', () => {
    const cases: Array<[Parameters<typeof resolveReasoningPayload>[0]]> = [
      [{ provider: 'openai', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini', effort: 'minimal' }],
      [{ provider: 'openai', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4.1', effort: 'high' }],
      [{ provider: 'dashscope', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen2.5-72b-instruct', effort: 'minimal' }],
      [{ provider: 'zhipu', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', model: 'glm-4-flash', effort: 'minimal' }],
      [{ provider: 'moonshot', baseUrl: 'https://api.moonshot.cn/v1', model: 'moonshot-v1-32k', effort: 'high' }],
      [{ provider: 'groq', baseUrl: 'https://api.groq.com/openai/v1', model: 'llama-3.3-70b-versatile', effort: 'high' }],
      [{ provider: 'custom', baseUrl: 'https://test.invalid', model: 'mock', effort: 'minimal' }],
    ];
    for (const [params] of cases) {
      expect(resolveReasoningPayload(params)).toEqual({ extraBody: {}, omitTemperature: false });
    }
  });

  it('maps minimal/low/high accurately across major provider protocols', () => {
    // OpenAI gpt-5 & o3/o4 omit temperature
    expect(
      resolveReasoningPayload({ provider: 'openai', baseUrl: 'https://api.openai.com/v1', model: 'gpt-5-mini', effort: 'minimal' })
    ).toMatchObject({ extraBody: { reasoning_effort: 'minimal' }, omitTemperature: true });
    expect(
      resolveReasoningPayload({ provider: 'openai', baseUrl: 'https://api.openai.com/v1', model: 'o4-mini', effort: 'minimal' })
    ).toMatchObject({ extraBody: { reasoning_effort: 'low' }, omitTemperature: true });

    // Gemini 2.5 Flash maps minimal -> none, Pro -> low
    expect(
      resolveReasoningPayload({ provider: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', model: 'gemini-2.5-flash', effort: 'minimal' })
    ).toMatchObject({ extraBody: { reasoning_effort: 'none' }, omitTemperature: false });
    expect(
      resolveReasoningPayload({ provider: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', model: 'gemini-2.5-pro', effort: 'minimal' })
    ).toMatchObject({ extraBody: { reasoning_effort: 'low' }, omitTemperature: false });

    // DashScope & SiliconFlow hybrid vs always-on thinking
    expect(
      resolveReasoningPayload({ provider: 'dashscope', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen3-32b', effort: 'minimal' })
    ).toEqual({ extraBody: { enable_thinking: false }, omitTemperature: false });
    expect(
      resolveReasoningPayload({ provider: 'dashscope', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen3-32b', effort: 'low' })
    ).toEqual({ extraBody: { enable_thinking: true, thinking_budget: 1024 }, omitTemperature: false });
    expect(
      resolveReasoningPayload({ provider: 'siliconflow', baseUrl: 'https://api.siliconflow.cn/v1', model: 'Pro/deepseek-ai/DeepSeek-R1', effort: 'minimal' })
    ).toEqual({ extraBody: {}, omitTemperature: false });

    // Zhipu, Volcengine, Moonshot, DeepSeek
    expect(
      resolveReasoningPayload({ provider: 'zhipu', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', model: 'glm-4.5-air', effort: 'minimal' })
    ).toEqual({ extraBody: { thinking: { type: 'disabled' } }, omitTemperature: false });
    expect(
      resolveReasoningPayload({ provider: 'volcengine', baseUrl: 'https://ark.cn-beijing.volces.com/api/v3', model: 'doubao-seed-1-6', effort: 'high' })
    ).toEqual({ extraBody: { thinking: { type: 'enabled' } }, omitTemperature: false });
    expect(
      resolveReasoningPayload({ provider: 'moonshot', baseUrl: 'https://api.moonshot.cn/v1', model: 'kimi-k2.5', effort: 'minimal' })
    ).toEqual({ extraBody: { thinking: { type: 'disabled' } }, omitTemperature: false });
    expect(
      resolveReasoningPayload({ provider: 'deepseek', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat', effort: 'minimal' })
    ).toEqual({ extraBody: {}, omitTemperature: false });
    expect(
      resolveReasoningPayload({ provider: 'deepseek', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat', effort: 'medium' })
    ).toEqual({ extraBody: { thinking: { type: 'enabled' } }, omitTemperature: false });

    // Auto mode omits reasoning field
    expect(
      resolveReasoningPayload({ provider: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', model: 'gemini-2.5-flash', effort: 'auto' })
    ).toEqual({ extraBody: {}, omitTemperature: false });
  });

  it('downgrades minimal -> low and drops rejected reasoning/temperature params across batches', async () => {
    const sentBodies: Array<Record<string, unknown>> = [];
    const blocks: SourceBlock[] = [
      { id: 'b0', page: 0, type: 'text', src: 'First paragraph.' },
      { id: 'b1', page: 0, type: 'text', src: 'Second paragraph.' },
    ];

    const fetchImpl: HttpFetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      sentBodies.push(body);
      if (body.reasoning_effort === 'none') {
        return makeJsonResponse('Invalid value for reasoning_effort: none is not supported', 400);
      }
      if (body.reasoning_effort === 'low') {
        return makeJsonResponse('Unknown parameter: reasoning_effort', 400);
      }
      if (body.temperature !== undefined) {
        return makeJsonResponse('temperature is unsupported for this model', 400);
      }
      const user = (body.messages as Array<{ content: string }>)[1].content;
      const req = JSON.parse(user.slice(user.lastIndexOf('\n{') + 1)) as Record<string, string>;
      const out = Object.fromEntries(Object.keys(req).map((k) => [k, `译-${k}`]));
      return makeJsonResponse(JSON.stringify(out), 200);
    };

    const translator = new OpenAITranslator({
      provider: 'gemini',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
      apiKey: 'test',
      model: 'gemini-2.5-flash',
      reasoningEffort: 'minimal',
      maxBatchBlocks: 1,
      fetchImpl,
    });

    const result = await translator.translateBlocks(blocks);
    expect(result.map((b) => b.translated)).toEqual(['译-b0', '译-b1']);
    expect(sentBodies[0].reasoning_effort).toBe('none');
    expect(sentBodies[1].reasoning_effort).toBe('low');
    expect(sentBodies[2].reasoning_effort).toBeUndefined();
    expect(sentBodies[3].temperature).toBeUndefined();
    // Second batch remembers all learned capabilities in a single request
    expect(sentBodies).toHaveLength(5);
    expect(sentBodies[4].reasoning_effort).toBeUndefined();
    expect(sentBodies[4].temperature).toBeUndefined();
  });

  it('classifies rejection messages and strips inline <think> tags cleanly', () => {
    expect(classifyReasoningRejection('Unsupported parameter: enable_thinking')).toBe('reasoning_unsupported');
    expect(classifyReasoningRejection('Invalid reasoning_effort: minimal not supported')).toBe('minimal_unsupported');
    expect(classifyReasoningRejection('Only the default temperature is supported')).toBe('temperature_unsupported');
    expect(classifyReasoningRejection('context_length_exceeded')).toBeNull();

    expect(stripThinkingTags('<think>{"wrong": 1}</think>\n{"b0": "正确"}')).toBe('{"b0": "正确"}');
    expect(stripThinkingTags('<thinking>analysis</thinking>  {"b0": "ok"}')).toBe('{"b0": "ok"}');
    expect(stripThinkingTags('<think>cut off before closing')).toBe('');
  });
});
