import { createServer, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createLlm } from '../../src/ask/llm.ts';

const KEY = 'test-key-not-real';
let seen: { url: string; headers: IncomingHttpHeaders; body: Record<string, unknown> }[] = [];
let answer: { status: number; body: unknown; location?: string } | 'silence';

const server = createServer((req, res) => {
  let body = '';
  req.on('data', (chunk) => (body += chunk));
  req.on('end', () => {
    seen.push({ url: req.url!, headers: req.headers, body: JSON.parse(body) });
    if (answer === 'silence') return;
    res.writeHead(answer.status, {
      'content-type': 'application/json',
      ...(answer.location && { location: answer.location }),
    });
    res.end(JSON.stringify(answer.body));
  });
});
let endpoint: string;
beforeAll(async () => {
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
});
afterAll(() => {
  server.closeAllConnections();
  server.close();
});

const ai = () => ({
  provider: 'azure', endpoint, key: KEY, model: 'my-deployment', inputUsdPerMtok: 2, outputUsdPerMtok: 8,
});
const request = {
  system: 'sys',
  messages: [
    { role: 'user' as const, content: 'how many?' },
    { role: 'assistant' as const, content: '', toolCalls: [{ id: 'c0', name: 'stats', input: { a: 1 } }] },
    { role: 'tool' as const, toolCallId: 'c0', content: '{}' },
  ],
  tools: [{ name: 'stats', description: 'd', parameters: { type: 'object' } }],
  forceTool: 'stats',
};

describe('createLlm', () => {
  it('is null without settings and refuses another provider', () => {
    expect(createLlm(null)).toBeNull();
    expect(() => createLlm({ ...ai(), provider: 'other' })).toThrow(/azure/);
  });

  it('sends the prompt, messages and tools only, and reads calls and cost', async () => {
    const call = (id: string, args: string) => ({ id, type: 'function', function: { name: 'stats', arguments: args } });
    answer = {
      status: 200,
      body: {
        choices: [{ message: { role: 'assistant', content: null, tool_calls: [call('c1', '{"x":1}'), call('c2', '{')] } }],
        usage: { prompt_tokens: 1000, completion_tokens: 500 },
      },
    };
    seen = [];
    const result = await createLlm(ai())!.call(request);
    expect(result).toEqual({
      text: '',
      toolCalls: [{ id: 'c1', name: 'stats', input: { x: 1 } }, { id: 'c2', name: 'stats', input: undefined }],
      costUsd: 0.006,
    });
    expect(seen[0]!.url).toBe('/openai/v1/chat/completions');
    expect(seen[0]!.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(Object.keys(seen[0]!.body).sort()).toEqual(
      ['max_completion_tokens', 'messages', 'model', 'tool_choice', 'tools'],
    );
    expect(seen[0]!.body.model).toBe('my-deployment');
  });

  it('fails without logging or repeating the key, the prompt or the provider’s message', async () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => vi.spyOn(console, m));
    answer = { status: 400, body: { error: { message: `bad prompt: how many? ${KEY}` } } };
    const error = await createLlm(ai())!.call(request).catch((e: Error) => e);
    expect(error).toHaveProperty('message', 'the AI provider call failed with status 400');
    expect((error as Error).cause).toBeUndefined();
    for (const spy of spies) {
      expect(spy).not.toHaveBeenCalled();
      spy.mockRestore();
    }
  });

  it('refuses a response without usage', async () => {
    answer = { status: 200, body: { choices: [{ message: { content: 'hi' } }] } };
    await expect(createLlm(ai())!.call(request)).rejects.toThrow(/incomplete/);
  });

  it('gives up after its timeout', async () => {
    answer = 'silence';
    seen = [];
    await expect(createLlm(ai(), { timeoutMs: 200 })!.call(request)).rejects.toThrow(/failed/);
    expect(seen).toHaveLength(1); // no retry (R65)
  });

  it('does not retry a server error', async () => {
    answer = { status: 500, body: {} };
    seen = [];
    await expect(createLlm(ai())!.call(request)).rejects.toThrow(/failed/);
    expect(seen).toHaveLength(1);
  });

  it('does not follow a redirect', async () => {
    answer = { status: 307, body: {}, location: `${endpoint}elsewhere` };
    seen = [];
    await expect(createLlm(ai())!.call(request)).rejects.toThrow(/failed/);
    expect(seen.map((r) => r.url)).toEqual(['/openai/v1/chat/completions']);
  });
});
