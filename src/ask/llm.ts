// The only file that knows the AI provider. Only the system prompt, the messages and the tool definitions are sent
// (PRD 7): no account or organization ids. Nothing here logs, and errors carry no request or response text.
import OpenAI, { APIError } from 'openai';
import type { Env } from '../lib/env.ts';

export type ToolDef = { name: string; description: string; parameters: Record<string, unknown> };
export type ToolCall = { id: string; name: string; input: unknown };
export type LlmMessage =
  | { role: 'user'; content: string }
  | { role: 'assistant'; content: string; toolCalls?: ToolCall[] }
  | { role: 'tool'; toolCallId: string; content: string };

export interface Llm {
  call(i: { system: string; messages: LlmMessage[]; tools: ToolDef[]; forceTool?: string }): Promise<{
    text: string;
    toolCalls: ToolCall[];
    costUsd: number;
  }>;
}

const TIMEOUT_MS = 30_000;
export const MAX_OUTPUT_TOKENS = 2000; // bounds what one call can cost

function wire(m: LlmMessage): OpenAI.ChatCompletionMessageParam {
  if (m.role === 'tool') return { role: 'tool', tool_call_id: m.toolCallId, content: m.content };
  if (m.role === 'user') return m;
  return {
    role: 'assistant',
    content: m.content,
    ...(m.toolCalls?.length && {
      tool_calls: m.toolCalls.map((c) => ({
        id: c.id,
        type: 'function' as const,
        function: { name: c.name, arguments: JSON.stringify(c.input ?? {}) },
      })),
    }),
  };
}

function parseArguments(json: string): unknown {
  try {
    return JSON.parse(json);
  } catch {
    return undefined; // the tool refuses it
  }
}

/** Azure's OpenAI-compatible v1 endpoint; `model` is the deployment name. */
function azure(ai: NonNullable<Env['ai']>, timeout: number): Llm {
  const client = new OpenAI({
    baseURL: `${ai.endpoint.replace(/\/+$/, '').replace(/\/openai\/v1$/, '')}/openai/v1/`,
    apiKey: ai.key,
    // Set here so the SDK takes nothing from OPENAI_* variables; its debug log would print prompts.
    organization: null,
    project: null,
    logLevel: 'off',
    timeout,
    maxRetries: 0, // a retried call may be billed twice and is counted once (R65)
    fetchOptions: { redirect: 'error' }, // the prompt goes to the configured endpoint only
  });
  return {
    async call({ system, messages, tools, forceTool }) {
      let response: OpenAI.ChatCompletion;
      try {
        response = await client.chat.completions.create({
          model: ai.model,
          messages: [{ role: 'system', content: system }, ...messages.map(wire)],
          max_completion_tokens: MAX_OUTPUT_TOKENS,
          ...(tools.length && { tools: tools.map((t) => ({ type: 'function' as const, function: t })) }),
          ...(forceTool && { tool_choice: { type: 'function' as const, function: { name: forceTool } } }),
        });
      } catch (error) {
        // Not passed on: a provider's message can quote the prompt.
        const status = error instanceof APIError ? error.status : undefined;
        throw Object.assign(new Error(`the AI provider call failed${status ? ` with status ${status}` : ''}`), { status });
      }
      const message = response.choices?.[0]?.message;
      const usage = response.usage;
      // Without usage the monthly cap could not be kept.
      if (!message || !usage) throw new Error('the AI provider returned an incomplete response');
      return {
        text: message.content ?? '',
        toolCalls: (message.tool_calls ?? []).flatMap((c) =>
          c.type === 'function'
            ? [{ id: c.id, name: c.function.name, input: parseArguments(c.function.arguments) }]
            : [],
        ),
        costUsd: (usage.prompt_tokens * ai.inputUsdPerMtok + usage.completion_tokens * ai.outputUsdPerMtok) / 1e6,
      };
    },
  };
}

/** Null when AI is not set up. */
export function createLlm(ai: Env['ai'], { timeoutMs = TIMEOUT_MS } = {}): Llm | null {
  if (!ai) return null;
  if (ai.provider !== 'azure') throw new Error('PULSE_AI_PROVIDER must be azure');
  return azure(ai, timeoutMs);
}
