import { describe, expect, it } from 'vitest';
import {
  clampTimeoutSec,
  DEFAULT_LLM_TIMEOUT_SEC,
  MAX_LLM_TIMEOUT_SEC,
  MIN_LLM_TIMEOUT_SEC,
  normalizeCopyMode,
  parseProviderProfiles,
  resolveEffectiveProvider,
  serializeProviderProfiles,
} from '../src/prefs';

describe('plugin prefs helpers', () => {
  it('clamps llmTimeoutSec within safe bounds and falls back on invalid values', () => {
    expect(clampTimeoutSec('')).toBe(DEFAULT_LLM_TIMEOUT_SEC);
    expect(clampTimeoutSec('abc')).toBe(DEFAULT_LLM_TIMEOUT_SEC);
    expect(clampTimeoutSec('0')).toBe(DEFAULT_LLM_TIMEOUT_SEC);
    expect(clampTimeoutSec('-10')).toBe(DEFAULT_LLM_TIMEOUT_SEC);
    expect(clampTimeoutSec('5')).toBe(MIN_LLM_TIMEOUT_SEC);
    expect(clampTimeoutSec('99999')).toBe(MAX_LLM_TIMEOUT_SEC);
    expect(clampTimeoutSec('300.6')).toBe(301);
  });

  it('infers effective provider for legacy configs and preserves explicit choices', () => {
    expect(resolveEffectiveProvider('', 'https://api.openai.com/v1')).toBe('openai');
    expect(resolveEffectiveProvider('', 'https://api.deepseek.com/v1')).toBe('deepseek');
    expect(resolveEffectiveProvider('', 'http://localhost:11434/v1')).toBe('ollama');
    expect(resolveEffectiveProvider('', 'https://proxy.example.org/v1')).toBe('custom');
    expect(resolveEffectiveProvider('openrouter', 'https://api.openai.com/v1')).toBe('openrouter');
    expect(resolveEffectiveProvider('invalid-id', 'https://api.zhipu.fake/v1')).toBe('custom');
  });

  it('round-trips per-provider local profiles safely and ignores corrupt JSON or unknown keys', () => {
    const serialized = serializeProviderProfiles({
      openai: { baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-oa', model: 'gpt-5-mini' },
      deepseek: { baseUrl: 'https://api.deepseek.com/v1', apiKey: 'sk-ds', model: 'deepseek-chat' },
      ollama: { baseUrl: 'http://127.0.0.1:11434/v1', apiKey: '', model: 'qwen3:8b' },
    });
    const parsed = parseProviderProfiles(serialized);
    expect(parsed).toEqual({
      openai: { baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-oa', model: 'gpt-5-mini' },
      deepseek: { baseUrl: 'https://api.deepseek.com/v1', apiKey: 'sk-ds', model: 'deepseek-chat' },
      ollama: { baseUrl: 'http://127.0.0.1:11434/v1', apiKey: '', model: 'qwen3:8b' },
    });

    expect(parseProviderProfiles('{bad json')).toEqual({});
    expect(parseProviderProfiles('[]')).toEqual({});
    expect(parseProviderProfiles('{"unknown":{"apiKey":"x"},"openai":{"apiKey":"ok","extra":1}}')).toEqual({
      openai: { apiKey: 'ok' },
    });
  });

  it('normalizes copyMode safely defaulting to plain', () => {
    expect(normalizeCopyMode(undefined)).toBe('plain');
    expect(normalizeCopyMode('')).toBe('plain');
    expect(normalizeCopyMode('plain')).toBe('plain');
    expect(normalizeCopyMode('invalid')).toBe('plain');
    expect(normalizeCopyMode('markdown')).toBe('markdown');
    expect(normalizeCopyMode(' Markdown ')).toBe('markdown');
  });
});
