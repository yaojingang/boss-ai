import { DEFAULT_VALUE_MODEL } from '../../contracts/src/value-models.js';
import { describe, expect, it, vi } from 'vitest';
import { loadLlmConfig, OpenAiDigestModel } from '../src/openai.js';

const input = { valueModel: { ...DEFAULT_VALUE_MODEL, focusProjects: ['Acme'] }, date: '2026-11-09', member: 'Acme 管理员', candidates: [{ index: 0, project: 'boss-ai', prompts: ['做后端方案'], sessions: 2, subAgentSessions: 1, turns: 4, tokens: 1000, startedAt: '2026-11-09T02:00:00Z', endedAt: '2026-11-09T03:00:00Z' }] };
const answer = { summary: '完成后端方案', next: ['开始开发'], tasks: [{ index: 0, title: '后端开发方案', status: 'done', type: '产品能力', business: 70, completion: 90, reuse: 80, strategy: 85, reason: '形成方案' }] };

function reply(body: unknown, status = 200) {
  return vi.fn(async () => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } }));
}

describe('loadLlmConfig', () => {
  it('needs base URL, key and model, and only allows HTTPS or loopback HTTP', () => {
    expect(loadLlmConfig({})).toBeNull();
    expect(loadLlmConfig({ BOSS_LLM_BASE_URL: 'https://api.example.com/v1', BOSS_LLM_API_KEY: 'k', BOSS_LLM_MODEL: 'm' })).toEqual({ baseUrl: 'https://api.example.com/v1', apiKey: 'k', model: 'm', timeoutMs: 120_000 });
    expect(loadLlmConfig({ BOSS_LLM_BASE_URL: 'http://127.0.0.1:8000/v1', BOSS_LLM_API_KEY: 'k', BOSS_LLM_MODEL: 'm' })?.baseUrl).toBe('http://127.0.0.1:8000/v1');
    expect(() => loadLlmConfig({ BOSS_LLM_BASE_URL: 'http://api.example.com/v1', BOSS_LLM_API_KEY: 'k', BOSS_LLM_MODEL: 'm' })).toThrow(/BOSS_LLM_BASE_URL/);
  });
});

describe('OpenAiDigestModel', () => {
  const config = { baseUrl: 'https://api.example.com/v1/', apiKey: 'secret-key', model: 'gpt-x', timeoutMs: 5000 };

  it('posts a JSON-mode chat completion and validates the answer', async () => {
    const fetchMock = reply({ id: 'chatcmpl-1', choices: [{ message: { content: JSON.stringify(answer) } }], usage: { prompt_tokens: 900, completion_tokens: 120 } });
    const model = new OpenAiDigestModel(config, fetchMock as unknown as typeof fetch);
    const result = await model.complete(input);
    expect(result).toEqual({ output: answer, promptTokens: 900, completionTokens: 120, externalRequestId: 'chatcmpl-1' });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://api.example.com/v1/chat/completions');
    expect(new Headers(init.headers).get('authorization')).toBe('Bearer secret-key');
    const body = JSON.parse(String(init.body));
    expect(body).toMatchObject({ model: 'gpt-x', response_format: { type: 'json_object' }, temperature: 0.2 });
    expect(body.messages[0].content).toContain('客户交付');
    expect(body.messages[0].content).toContain('valueModel.focusProjects');
    expect(JSON.parse(body.messages[1].content).valueModel.focusProjects).toEqual(['Acme']);
    expect(JSON.parse(body.messages[1].content)).toEqual(input);
    expect(model.name).toBe('gpt-x');
  });

  it('accepts a JSON answer wrapped in a code fence', async () => {
    const model = new OpenAiDigestModel(config, reply({ choices: [{ message: { content: `\`\`\`json\n${JSON.stringify(answer)}\n\`\`\`` } }] }) as unknown as typeof fetch);
    expect((await model.complete(input)).output.summary).toBe('完成后端方案');
  });

  it('preserves response request IDs on success and HTTP failure without copying response text', async () => {
    const ok = new OpenAiDigestModel(config, async()=>new Response(JSON.stringify({id:'completion-1',choices:[{message:{content:JSON.stringify(answer)}}]}),{headers:{'x-request-id':'req_success'}}));
    expect((await ok.complete(input)).externalRequestId).toBe('req_success');
    const bad = new OpenAiDigestModel(config, async()=>new Response('private vendor response',{status:503,headers:{'x-request-id':'req_failed'}}));
    await expect(bad.complete(input)).rejects.toMatchObject({message:'LLM_HTTP_503',externalRequestId:'req_failed'});
  });

  it('reports HTTP errors and malformed answers without leaking the key', async () => {
    const failing = new OpenAiDigestModel(config, reply({ error: { message: 'bad key secret-key' } }, 401) as unknown as typeof fetch);
    await expect(failing.complete(input)).rejects.toThrow('LLM_HTTP_401');
    await expect(failing.complete(input)).rejects.not.toThrow(/secret-key/);
    const malformed = new OpenAiDigestModel(config, reply({ choices: [{ message: { content: '{"summary": 1}' } }] }) as unknown as typeof fetch);
    await expect(malformed.complete(input)).rejects.toThrow('LLM_INVALID_OUTPUT');
    const notJson = new OpenAiDigestModel(config, reply({ choices: [{ message: { content: '好的，下面是结果' } }] }) as unknown as typeof fetch);
    await expect(notJson.complete(input)).rejects.toThrow('LLM_INVALID_OUTPUT');
  });
});
