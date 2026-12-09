/**
 * Native Anthropic Messages API driver (`/v1/messages` + `/v1/messages/count_tokens`)
 * for QwenWork 2.0.2 MaaS models whose `chat-modes-v2` format is `anthropic/messages`.
 *
 * Features:
 * - Native ephemeral prompt caching breakpoints (`cache_control`) on system, tools, and history
 * - Adaptive thinking + `output_config.effort` (or `thinking: { type: "disabled" }` for `none`)
 * - Native multimodal base64 image blocks in both user and tool_result turns
 * - Disjoint DSH TokenUsage accounting
 */

import { DEFAULT_MAX_OUTPUT_TOKENS } from '../../shared/sites.js';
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

export const ANTHROPIC_MESSAGES_PATH = '/v1/messages';
export const ANTHROPIC_COUNT_TOKENS_PATH = '/v1/messages/count_tokens';
export const ANTHROPIC_VERSION = '2023-06-01';

const PROTECTED_KEYS = new Set([
  'model',
  'messages',
  'system',
  'tools',
  'stream',
  'max_tokens',
  'thinking',
  'output_config',
]);

type AnthropicContentBlock =
  | { type: 'text'; text: string; cache_control?: { type: 'ephemeral' } }
  | { type: 'image'; source: { type: 'base64'; media_type: string; data: string }; cache_control?: { type: 'ephemeral' } }
  | { type: 'tool_use'; id: string; name: string; input: Record<string, unknown> }
  | {
      type: 'tool_result';
      tool_use_id: string;
      content: string | Array<
        | { type: 'text'; text: string }
        | { type: 'image'; source: { type: 'base64'; media_type: string; data: string } }
      >;
      is_error?: boolean;
      cache_control?: { type: 'ephemeral' };
    };

interface AnthropicMessage {
  role: 'user' | 'assistant';
  content: AnthropicContentBlock[];
}

function encodeContentParts(parts: readonly DriverContentPart[]): AnthropicContentBlock[] {
  const blocks: AnthropicContentBlock[] = [];
  for (const part of parts) {
    if (part.type === 'text') {
      if (part.text !== '') blocks.push({ type: 'text', text: part.text });
    } else {
      blocks.push({
        type: 'image',
        source: {
          type: 'base64',
          media_type: part.mediaType,
          data: part.base64Data,
        },
      });
    }
  }
  return blocks;
}

function parseToolInput(rawArgs: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(rawArgs);
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function encodeMessages(messages: readonly DriverMessage[]): {
  readonly systemBlocks: Array<{ type: 'text'; text: string; cache_control?: { type: 'ephemeral' } }>;
  readonly anthropicMessages: AnthropicMessage[];
} {
  const systemBlocks: Array<{ type: 'text'; text: string; cache_control?: { type: 'ephemeral' } }> =
    [];
  const anthropicMessages: AnthropicMessage[] = [];

  const pushRole = (role: 'user' | 'assistant', blocks: AnthropicContentBlock[]) => {
    if (blocks.length === 0) return;
    const prev = anthropicMessages[anthropicMessages.length - 1];
    if (prev !== undefined && prev.role === role) {
      prev.content.push(...blocks);
    } else {
      anthropicMessages.push({ role, content: [...blocks] });
    }
  };

  for (const msg of messages) {
    if (msg.role === 'system') {
      if (msg.text !== '') {
        systemBlocks.push({ type: 'text', text: msg.text });
      }
      continue;
    }

    if (msg.role === 'user') {
      pushRole('user', encodeContentParts(msg.parts));
      continue;
    }

    if (msg.role === 'assistant') {
      const blocks: AnthropicContentBlock[] = [];
      if (msg.text !== '') {
        blocks.push({ type: 'text', text: msg.text });
      }
      for (const tc of msg.toolCalls) {
        blocks.push({
          type: 'tool_use',
          id: tc.id,
          name: tc.name,
          input: parseToolInput(tc.arguments),
        });
      }
      pushRole('assistant', blocks);
      continue;
    }

    if (msg.role === 'tool') {
      const hasImage = msg.parts.some((p) => p.type === 'image');
      const content = hasImage
        ? msg.parts
            .map((p) =>
              p.type === 'text'
                ? ({ type: 'text', text: p.text } as const)
                : ({
                    type: 'image',
                    source: { type: 'base64', media_type: p.mediaType, data: p.base64Data },
                  } as const),
            )
            .filter((b) => b.type === 'image' || b.text !== '')
        : msg.parts
            .filter((p): p is { readonly type: 'text'; readonly text: string } => p.type === 'text')
            .map((p) => p.text)
            .join('');

      pushRole('user', [
        {
          type: 'tool_result',
          tool_use_id: msg.toolCallId,
          content,
          ...(msg.isError === true ? { is_error: true } : {}),
        },
      ]);
    }
  }

  // Place ephemeral prompt cache breakpoints:
  // 1) Last system block
  if (systemBlocks.length > 0) {
    systemBlocks[systemBlocks.length - 1]!.cache_control = { type: 'ephemeral' };
  }
  // 2) Latest user turn's last block
  for (let i = anthropicMessages.length - 1; i >= 0; i -= 1) {
    const msg = anthropicMessages[i]!;
    if (msg.role === 'user' && msg.content.length > 0) {
      const lastBlock = msg.content[msg.content.length - 1]!;
      if (lastBlock.type !== 'tool_use') {
        lastBlock.cache_control = { type: 'ephemeral' };
      }
      break;
    }
  }

  return { systemBlocks, anthropicMessages };
}

function mapStopReason(raw: string | null, hadToolCalls: boolean): DriverFinishReason {
  if (raw === 'tool_use') return 'tool-calls';
  if (raw === 'max_tokens') return 'max-tokens';
  if (hadToolCalls && raw === 'end_turn') return 'tool-calls';
  return 'stop';
}

function toNonNegInt(value: unknown): number | undefined {
  const n = asFiniteNumber(value);
  return n !== null && n >= 0 ? Math.round(n) : undefined;
}

class AnthropicStreamParser implements DriverStreamParser {
  private readonly toolSlots = new Map<number, number>();
  private nextToolSlot = 0;
  private startInputTokens = 0;
  private startCacheRead = 0;
  private startCacheWrite = 0;
  private sawToolUse = false;

  push(event: SseEvent): DriverStreamEvent[] {
    let parsed: unknown;
    try {
      parsed = JSON.parse(event.data);
    } catch {
      return [];
    }
    if (!isRecord(parsed)) return [];

    const type = asNonEmptyString(parsed.type) ?? event.event ?? '';

    if (type === 'ping' || type === 'message_stop' || type === 'content_block_stop') {
      return [];
    }

    if (type === 'error') {
      return [{ kind: 'error', error: parseUpstreamErrorText(event.data) }];
    }

    if (type === 'message_start') {
      const msg = isRecord(parsed.message) ? parsed.message : null;
      const usage = isRecord(msg?.usage) ? msg.usage : null;
      if (usage !== null) {
        this.startInputTokens = toNonNegInt(usage.input_tokens) ?? 0;
        this.startCacheRead = toNonNegInt(usage.cache_read_input_tokens) ?? 0;
        this.startCacheWrite = toNonNegInt(usage.cache_creation_input_tokens) ?? 0;
      }
      return [];
    }

    if (type === 'content_block_start') {
      const block = isRecord(parsed.content_block) ? parsed.content_block : null;
      const index = toNonNegInt(parsed.index);
      if (block !== null && block.type === 'tool_use' && index !== undefined) {
        const slotIndex = this.nextToolSlot;
        this.nextToolSlot += 1;
        this.toolSlots.set(index, slotIndex);
        this.sawToolUse = true;
        const id = asNonEmptyString(block.id) ?? undefined;
        const name = asNonEmptyString(block.name) ?? undefined;
        return [
          {
            kind: 'tool-call-delta',
            slotIndex,
            ...(id !== undefined ? { id } : {}),
            ...(name !== undefined ? { name } : {}),
            argumentsDelta: '',
          },
        ];
      }
      return [];
    }

    if (type === 'content_block_delta') {
      const delta = isRecord(parsed.delta) ? parsed.delta : null;
      if (delta === null) return [];
      const deltaType = asNonEmptyString(delta.type);

      if (deltaType === 'thinking_delta' && typeof delta.thinking === 'string' && delta.thinking !== '') {
        return [{ kind: 'reasoning-delta', text: delta.thinking }];
      }
      if (deltaType === 'text_delta' && typeof delta.text === 'string' && delta.text !== '') {
        return [{ kind: 'text-delta', text: delta.text }];
      }
      if (deltaType === 'input_json_delta' && typeof delta.partial_json === 'string') {
        const index = toNonNegInt(parsed.index);
        const slotIndex = index !== undefined ? this.toolSlots.get(index) : undefined;
        if (slotIndex !== undefined) {
          return [
            {
              kind: 'tool-call-delta',
              slotIndex,
              argumentsDelta: delta.partial_json,
            },
          ];
        }
      }
      return [];
    }

    if (type === 'message_delta') {
      const out: DriverStreamEvent[] = [];
      const usage = isRecord(parsed.usage) ? parsed.usage : null;
      if (usage !== null) {
        const inputTokens = toNonNegInt(usage.input_tokens) ?? this.startInputTokens;
        const outputTokens = toNonNegInt(usage.output_tokens) ?? 0;
        const cacheRead =
          toNonNegInt(usage.cache_read_input_tokens) ?? this.startCacheRead;
        const cacheWrite =
          toNonNegInt(usage.cache_creation_input_tokens) ?? this.startCacheWrite;
        const normalized: NormalizedUsage = {
          inputTokens,
          outputTokens,
          totalTokens: inputTokens + cacheRead + cacheWrite + outputTokens,
          ...(cacheRead > 0 ? { cacheReadTokens: cacheRead } : {}),
          ...(cacheWrite > 0 ? { cacheWriteTokens: cacheWrite } : {}),
        };
        out.push({ kind: 'usage', usage: normalized });
      }
      const delta = isRecord(parsed.delta) ? parsed.delta : null;
      const stopReason = asNonEmptyString(delta?.stop_reason);
      if (stopReason !== null) {
        out.push({ kind: 'finish', reason: mapStopReason(stopReason, this.sawToolUse) });
      }
      return out;
    }

    return [];
  }

  finish(): DriverStreamEvent[] {
    return [];
  }
}

export const anthropicMessagesDriver: ProtocolDriver = {
  protocol: 'anthropic/messages',

  encodeRequest(input: DriverRequestInput): DriverEncodedRequest {
    const { systemBlocks, anthropicMessages } = encodeMessages(input.messages);
    const body: Record<string, unknown> = {};

    if (input.modelParams !== undefined) {
      for (const [key, value] of Object.entries(input.modelParams)) {
        if (!PROTECTED_KEYS.has(key) && key !== 'reasoning_effort') {
          body[key] = value;
        }
      }
    }

    body.model = input.model;
    body.messages = anthropicMessages;
    body.max_tokens = input.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS;
    body.stream = true;

    if (systemBlocks.length > 0) {
      body.system = systemBlocks;
    }

    if (input.tools.length > 0) {
      const tools = input.tools.map((tool, index) => ({
        name: tool.name,
        description: tool.description,
        input_schema: tool.parameters,
        ...(index === input.tools.length - 1 ? { cache_control: { type: 'ephemeral' } } : {}),
      }));
      body.tools = tools;
    }

    if (typeof input.temperature === 'number' && Number.isFinite(input.temperature)) {
      body.temperature = input.temperature;
    }
    if (input.stop !== undefined && input.stop.length > 0) {
      body.stop_sequences = [...input.stop];
    }

    if (input.isReasoning) {
      if (input.reasoningEffort === 'none') {
        body.thinking = { type: 'disabled' };
      } else {
        body.thinking = { type: 'adaptive' };
        if (input.reasoningEffort !== undefined) {
          body.output_config = { effort: input.reasoningEffort };
        }
      }
    }

    return {
      path: ANTHROPIC_MESSAGES_PATH,
      headers: {
        'anthropic-version': ANTHROPIC_VERSION,
      },
      body,
    };
  },

  createStreamParser(): DriverStreamParser {
    return new AnthropicStreamParser();
  },
};

export async function countAnthropicTokens(options: {
  readonly maasBaseUrl: string;
  readonly accessToken: string;
  readonly sessionId: string;
  readonly input: DriverRequestInput;
  readonly fetchImpl: (endpoint: string, url: string, init: RequestInit) => Promise<Response>;
  readonly signal?: AbortSignal;
}): Promise<number> {
  const encoded = anthropicMessagesDriver.encodeRequest(options.input);
  const { stream: _stream, max_tokens: _maxTokens, ...countBody } = encoded.body;
  const url = `${options.maasBaseUrl}${ANTHROPIC_COUNT_TOKENS_PATH}`;

  const response = await options.fetchImpl(options.maasBaseUrl, url, {
    method: 'POST',
    headers: buildMaasRequestHeaders({
      token: options.accessToken,
      sessionId: options.sessionId,
      accept: 'application/json',
      extraHeaders: encoded.headers,
    }),
    body: JSON.stringify(countBody),
    signal: options.signal,
  });

  const text = await readResponseText(response, { signal: options.signal, maxBytes: 128 * 1024 });
  if (!response.ok) {
    throw new QwenError(
      response.status === 401 || response.status === 403
        ? QwenErrorCode.API_UNAUTHORIZED
        : QwenErrorCode.API_ERROR,
      `count_tokens 失败（HTTP ${response.status}）：${redactSecrets(text, 200)}`,
      { status: response.status },
    );
  }
  const parsed: unknown = JSON.parse(text);
  const count = isRecord(parsed) ? asFiniteNumber(parsed.input_tokens) : null;
  if (count === null || count < 0) {
    throw new QwenError(QwenErrorCode.SCHEMA_INVALID, 'count_tokens 响应缺少 input_tokens。');
  }
  return Math.round(count);
}
