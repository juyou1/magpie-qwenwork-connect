/**
 * Native OpenAI Responses API driver (`/v1/responses` + `/v1/responses/compact`)
 * for QwenWork 2.0.2 MaaS models whose `chat-modes-v2` format is `openai/responses`.
 */

import { QwenError, QwenErrorCode, parseUpstreamErrorText, redactSecrets } from '../errors.js';
import { buildMaasRequestHeaders } from '../headers.js';
import { asFiniteNumber, asNonEmptyString, isRecord, readResponseText } from '../http.js';
import type { SseEvent } from '../sse.js';
import type {
  DriverContentPart,
  DriverEncodedRequest,
  DriverFinishReason,
  DriverMessage,
  DriverRequestInput,
  DriverStreamEvent,
  DriverStreamParser,
  NormalizedUsage,
  ProtocolDriver,
} from './types.js';

export const OPENAI_RESPONSES_PATH = '/v1/responses';
export const OPENAI_RESPONSES_COMPACT_PATH = '/v1/responses/compact';

const PROTECTED_KEYS = new Set([
  'model',
  'instructions',
  'input',
  'tools',
  'stream',
  'max_output_tokens',
]);

function encodeInputParts(parts: readonly DriverContentPart[]): Array<
  | { type: 'input_text'; text: string }
  | { type: 'input_image'; image_url: string }
> {
  const out: Array<
    | { type: 'input_text'; text: string }
    | { type: 'input_image'; image_url: string }
  > = [];
  for (const part of parts) {
    if (part.type === 'text') {
      if (part.text !== '') out.push({ type: 'input_text', text: part.text });
    } else {
      out.push({
        type: 'input_image',
        image_url: `data:${part.mediaType};base64,${part.base64Data}`,
      });
    }
  }
  return out;
}

function encodeMessages(messages: readonly DriverMessage[]): {
  readonly instructions: string;
  readonly input: unknown[];
} {
  const systemParts: string[] = [];
  const input: unknown[] = [];

  for (const msg of messages) {
    if (msg.role === 'system') {
      if (msg.text !== '') systemParts.push(msg.text);
      continue;
    }

    if (msg.role === 'user') {
      const content = encodeInputParts(msg.parts);
      if (content.length > 0) {
        input.push({ type: 'message', role: 'user', content });
      }
      continue;
    }

    if (msg.role === 'assistant') {
      if (msg.text !== '') {
        input.push({
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: msg.text }],
        });
      }
      for (const tc of msg.toolCalls) {
        input.push({
          type: 'function_call',
          call_id: tc.id,
          name: tc.name,
          arguments: tc.arguments,
        });
      }
      continue;
    }

    if (msg.role === 'tool') {
      const hasImage = msg.parts.some((p) => p.type === 'image');
      const output = hasImage
        ? encodeInputParts(msg.parts)
        : msg.parts
            .filter((p): p is { readonly type: 'text'; readonly text: string } => p.type === 'text')
            .map((p) => p.text)
            .join('');
      input.push({
        type: 'function_call_output',
        call_id: msg.toolCallId,
        output,
      });
    }
  }

  return {
    instructions: systemParts.join('\n\n'),
    input,
  };
}

function toNonNegInt(value: unknown): number | undefined {
  const n = asFiniteNumber(value);
  return n !== null && n >= 0 ? Math.round(n) : undefined;
}

function parseResponsesUsage(raw: unknown): NormalizedUsage | null {
  if (!isRecord(raw)) return null;
  const rawInput = toNonNegInt(raw.input_tokens);
  const output = toNonNegInt(raw.output_tokens);
  const total = toNonNegInt(raw.total_tokens);
  if (rawInput === undefined && output === undefined && total === undefined) return null;

  const inputDetails = isRecord(raw.input_tokens_details) ? raw.input_tokens_details : undefined;
  const outputDetails = isRecord(raw.output_tokens_details) ? raw.output_tokens_details : undefined;
  const cached = toNonNegInt(inputDetails?.cached_tokens) ?? 0;
  const reasoning = toNonNegInt(outputDetails?.reasoning_tokens);
  const totalInput = rawInput ?? 0;
  const cacheRead = Math.min(cached, totalInput);
  const inputTokens = Math.max(0, totalInput - cacheRead);
  const outputTokens = output ?? 0;

  return {
    inputTokens,
    outputTokens,
    totalTokens: total ?? totalInput + outputTokens,
    ...(cacheRead > 0 ? { cacheReadTokens: cacheRead } : {}),
    ...(reasoning !== undefined && reasoning > 0 ? { reasoningTokens: reasoning } : {}),
  };
}

class OpenAiResponsesStreamParser implements DriverStreamParser {
  private readonly slotByOutputIndex = new Map<number, number>();
  private readonly slotByItemId = new Map<string, number>();
  private nextSlot = 0;
  private sawFunctionCall = false;

  push(event: SseEvent): DriverStreamEvent[] {
    let parsed: unknown;
    try {
      parsed = JSON.parse(event.data);
    } catch {
      return [];
    }
    if (!isRecord(parsed)) return [];

    const type = asNonEmptyString(parsed.type) ?? event.event ?? '';

    if (type === 'error' || type === 'response.failed') {
      const responseRec = isRecord(parsed.response) ? parsed.response : null;
      const errSource = responseRec?.error !== undefined ? JSON.stringify({ error: responseRec.error }) : event.data;
      return [{ kind: 'error', error: parseUpstreamErrorText(errSource) }];
    }

    if (
      (type === 'response.reasoning_summary_text.delta' || type === 'response.reasoning_text.delta') &&
      typeof parsed.delta === 'string' &&
      parsed.delta !== ''
    ) {
      return [{ kind: 'reasoning-delta', text: parsed.delta }];
    }

    if (type === 'response.output_text.delta' && typeof parsed.delta === 'string' && parsed.delta !== '') {
      return [{ kind: 'text-delta', text: parsed.delta }];
    }

    if (type === 'response.output_item.added') {
      const item = isRecord(parsed.item) ? parsed.item : null;
      if (item !== null && item.type === 'function_call') {
        this.sawFunctionCall = true;
        const slotIndex = this.nextSlot;
        this.nextSlot += 1;
        const outputIndex = toNonNegInt(parsed.output_index);
        if (outputIndex !== undefined) this.slotByOutputIndex.set(outputIndex, slotIndex);
        const itemId = asNonEmptyString(item.id);
        if (itemId !== null) this.slotByItemId.set(itemId, slotIndex);

        const callId = asNonEmptyString(item.call_id) ?? itemId ?? undefined;
        const name = asNonEmptyString(item.name) ?? undefined;
        return [
          {
            kind: 'tool-call-delta',
            slotIndex,
            ...(callId !== undefined ? { id: callId } : {}),
            ...(name !== undefined ? { name } : {}),
            argumentsDelta: '',
          },
        ];
      }
      return [];
    }

    if (type === 'response.function_call_arguments.delta' && typeof parsed.delta === 'string') {
      const outputIndex = toNonNegInt(parsed.output_index);
      const itemId = asNonEmptyString(parsed.item_id);
      const slotIndex =
        (itemId !== null ? this.slotByItemId.get(itemId) : undefined) ??
        (outputIndex !== undefined ? this.slotByOutputIndex.get(outputIndex) : undefined);
      if (slotIndex !== undefined) {
        return [{ kind: 'tool-call-delta', slotIndex, argumentsDelta: parsed.delta }];
      }
      return [];
    }

    if (type === 'response.completed' || type === 'response.incomplete') {
      const responseRec = isRecord(parsed.response) ? parsed.response : null;
      const out: DriverStreamEvent[] = [];
      const usage = parseResponsesUsage(responseRec?.usage);
      if (usage !== null) {
        out.push({ kind: 'usage', usage });
      }
      const incompleteDetails = isRecord(responseRec?.incomplete_details)
        ? responseRec.incomplete_details
        : null;
      const incompleteReason = asNonEmptyString(incompleteDetails?.reason);
      const reason: DriverFinishReason =
        type === 'response.incomplete' && incompleteReason === 'max_output_tokens'
          ? 'max-tokens'
          : this.sawFunctionCall
            ? 'tool-calls'
            : 'stop';
      out.push({ kind: 'finish', reason });
      return out;
    }

    return [];
  }

  finish(): DriverStreamEvent[] {
    return [];
  }
}

export const openAiResponsesDriver: ProtocolDriver = {
  protocol: 'openai/responses',

  encodeRequest(input: DriverRequestInput): DriverEncodedRequest {
    const { instructions, input: wireInput } = encodeMessages(input.messages);
    const body: Record<string, unknown> = {};

    if (input.modelParams !== undefined) {
      for (const [key, value] of Object.entries(input.modelParams)) {
        if (!PROTECTED_KEYS.has(key) && key !== 'reasoning_effort') {
          body[key] = value;
        }
      }
    }

    body.model = input.model;
    body.input = wireInput;
    body.stream = true;

    if (instructions !== '') {
      body.instructions = instructions;
    }

    if (input.tools.length > 0) {
      body.tools = input.tools.map((tool) => ({
        type: 'function',
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
      }));
    }

    if (input.maxOutputTokens !== undefined && input.maxOutputTokens > 0) {
      body.max_output_tokens = input.maxOutputTokens;
    }
    if (typeof input.temperature === 'number' && Number.isFinite(input.temperature)) {
      body.temperature = input.temperature;
    }

    if (input.isReasoning && input.reasoningEffort !== undefined) {
      body.reasoning = { effort: input.reasoningEffort, summary: 'auto' };
    }

    return {
      path: OPENAI_RESPONSES_PATH,
      headers: {},
      body,
    };
  },

  createStreamParser(): DriverStreamParser {
    return new OpenAiResponsesStreamParser();
  },
};

export async function compactResponsesHistory(options: {
  readonly maasBaseUrl: string;
  readonly accessToken: string;
  readonly sessionId: string;
  readonly input: DriverRequestInput;
  readonly fetchImpl: (endpoint: string, url: string, init: RequestInit) => Promise<Response>;
  readonly signal?: AbortSignal;
}): Promise<unknown> {
  const encoded = openAiResponsesDriver.encodeRequest(options.input);
  const { stream: _stream, ...compactBody } = encoded.body;
  const url = `${options.maasBaseUrl}${OPENAI_RESPONSES_COMPACT_PATH}`;

  const response = await options.fetchImpl(options.maasBaseUrl, url, {
    method: 'POST',
    headers: buildMaasRequestHeaders({
      token: options.accessToken,
      sessionId: options.sessionId,
      accept: 'application/json',
    }),
    body: JSON.stringify(compactBody),
    signal: options.signal,
  });

  const text = await readResponseText(response, { signal: options.signal });
  if (!response.ok) {
    throw new QwenError(
      response.status === 401 || response.status === 403
        ? QwenErrorCode.API_UNAUTHORIZED
        : QwenErrorCode.API_ERROR,
      `responses/compact 失败（HTTP ${response.status}）：${redactSecrets(text, 200)}`,
      { status: response.status },
    );
  }
  return JSON.parse(text);
}
