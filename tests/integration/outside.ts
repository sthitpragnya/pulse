// Everything outside Pulse that is not Slack: the AI provider, Slack's response_url and the tools connectors read.
// It imports nothing of the app, so that a mock factory can load it.
import { vi } from 'vitest';

export type ModelRequest = {
  messages: { role: 'system' | 'user' | 'assistant' | 'tool'; content: string }[];
  tool_choice?: unknown;
};
type Step = string | { name: string; input: unknown }[];

/** What was posted to a response_url. */
export const hooks: { url: string; body: any }[] = [];

export const model = {
  requests: [] as ModelRequest[],
  /** The arguments of the forced interpretation call. */
  interpret: (_question: string): unknown => ({ kind: 'unrelated' }),
  /** Step `n` (from 0) of the answer: text, or tool calls. `results` are the tools' answers so far. */
  answer: (_n: number, _results: any[]): Step | Promise<Step> => 'Done.',
  /** Runs before every call; may throw a Response to be sent instead. */
  before: (async () => {}) as (r: ModelRequest) => Promise<void>,
  /** What Pulse told the model: its own words and the tools' answers, not what the model said itself. */
  told: () => model.requests.flatMap((r) => r.messages.filter((m) => m.role !== 'assistant').map((m) => m.content)),
};

async function complete(request: ModelRequest): Promise<Response> {
  model.requests.push(request);
  await model.before(request);
  const n = request.messages.filter((m) => m.role === 'assistant').length;
  const results = request.messages.filter((m) => m.role === 'tool').map((m) => JSON.parse(m.content));
  const question = () => JSON.parse(request.messages.find((m) => m.role === 'user')!.content).question as string;
  const step: Step = request.tool_choice
    ? [{ name: 'interpret', input: model.interpret(question()) }]
    : await model.answer(n, results);
  const calls = typeof step === 'string' ? [] : step;
  return Response.json({
    choices: [
      {
        message: {
          role: 'assistant',
          content: typeof step === 'string' ? step : '',
          tool_calls: calls.map((c, i) => ({
            id: `c${n}_${i}`,
            type: 'function',
            function: { name: c.name, arguments: JSON.stringify(c.input) },
          })),
        },
      },
    ],
    usage: { prompt_tokens: 10, completion_tokens: 10 },
  });
}

export const AI_ENDPOINT = 'https://ai.invalid';
// One function for the whole file: the AI library keeps the fetch it found when it was set up.
vi.stubGlobal('fetch', async (input: any, init?: any) => {
  const url = String(input.url ?? input);
  if (url.startsWith('https://hooks.slack.com/')) {
    hooks.push({ url, body: JSON.parse(String(init.body)) });
    return new Response('ok');
  }
  if (url.startsWith(`${AI_ENDPOINT}/`)) {
    try {
      return await complete(JSON.parse(String(init.body)));
    } catch (thrown) {
      if (thrown instanceof Response) return thrown;
      throw thrown;
    }
  }
  throw new Error('a real network call');
});

type ToolReply = { status?: number; body: unknown };
/** The tools behind connectors. Used as the mock of src/connectors/safeFetch.ts. */
export const tool = {
  answer: (async () => ({ body: { value: 5 } })) as (url: string, init: any) => Promise<ToolReply>,
};
export const createSafeFetch = () => async (url: string, init: any) => {
  const { status = 200, body } = await tool.answer(url, init);
  return { status, headers: new Headers(), text: typeof body === 'string' ? body : JSON.stringify(body), ms: 1 };
};
