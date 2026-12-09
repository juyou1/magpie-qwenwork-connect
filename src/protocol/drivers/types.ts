/**
 * Unified ProtocolDriver contract for QwenWork 2.5.1 MaaS multi-protocol streaming:
 * - anthropic/messages
 * - openai/chat-completions
 * - openai/responses
 * - gemini
 */

import type { ApiProtocol, ReasoningEffort } from '../../shared/catalog.js';
import type { ParsedUpstreamFailure } from '../errors.js';
import type { SseEvent } from '../sse.js';

export interface DriverImagePart {
  readonly type: 'image';
  readonly mediaType: string;
  readonly base64Data: string;
}

export interface DriverTextPart {
  readonly type: 'text';
  readonly text: string;
}

export type DriverContentPart = DriverTextPart | DriverImagePart;

export interface DriverToolCall {
  readonly id: string;
  readonly name: string;
  readonly arguments: string;
}

export type DriverMessage =
  | { readonly role: 'system'; readonly text: string }
  | { readonly role: 'user'; readonly parts: readonly DriverContentPart[] }
  | {
      readonly role: 'assistant';
      readonly text: string;
      readonly toolCalls: readonly DriverToolCall[];
      readonly replayState?: unknown;
    }
  | {
      readonly role: 'tool';
      readonly toolCallId: string;
      readonly parts: readonly DriverContentPart[];
      readonly isError?: boolean;
    };

export interface DriverToolSpec {
  readonly name: string;
  readonly description: string;
  readonly parameters: Record<string, unknown>;
}

export interface DriverRequestInput {
  readonly model: string;
  readonly messages: readonly DriverMessage[];
  readonly tools: readonly DriverToolSpec[];
  readonly isReasoning: boolean;
  readonly reasoningEffort?: ReasoningEffort;
  readonly maxOutputTokens?: number;
  readonly temperature?: number;
  readonly stop?: readonly string[];
  readonly modelParams?: Readonly<Record<string, unknown>>;
}

export interface DriverEncodedRequest {
  readonly path: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Record<string, unknown>;
}

export interface NormalizedUsage {
  /** Uncached prompt tokens (DSH disjoint accounting). */
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly totalTokens: number;
  readonly cacheReadTokens?: number;
  readonly cacheWriteTokens?: number;
  readonly reasoningTokens?: number;
}

export type DriverFinishReason = 'stop' | 'tool-calls' | 'max-tokens';

export type DriverStreamEvent =
  | { readonly kind: 'reasoning-delta'; readonly text: string }
  | { readonly kind: 'text-delta'; readonly text: string }
  | {
      readonly kind: 'tool-call-delta';
      readonly slotIndex: number;
      readonly id?: string;
      readonly name?: string;
      readonly argumentsDelta: string;
    }
  | { readonly kind: 'usage'; readonly usage: NormalizedUsage }
  | { readonly kind: 'finish'; readonly reason: DriverFinishReason; readonly replayState?: unknown }
  | { readonly kind: 'error'; readonly error: ParsedUpstreamFailure };

export interface DriverStreamParser {
  push(event: SseEvent): DriverStreamEvent[];
  finish(): DriverStreamEvent[];
}

export interface ProtocolDriver {
  readonly protocol: ApiProtocol;
  encodeRequest(input: DriverRequestInput): DriverEncodedRequest;
  createStreamParser(): DriverStreamParser;
}
