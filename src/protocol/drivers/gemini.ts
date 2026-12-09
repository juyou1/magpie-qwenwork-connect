/**
 * Native Gemini GenerateContent API driver (`/v1/contents`)
 * for QwenWork 2.5.1 MaaS models whose `chat-modes-v2` protocol/format is `gemini`.
 *
 * Aligns with QwenWork 2.5.1 managed MaaS proxy + `@ai-sdk/google`:
 * - Upstream endpoint: `POST {maasBaseUrl}/v1/contents` with `{ model, stream: true, ... }`
 * - Authentication: `Authorization: Bearer {T2}` (no `x-goog-api-key`)
 * - Preserves `thoughtSignature` across multi-turn tool calls via DSH `ReplayEnvelope`
 * - Disjoint DSH TokenUsage accounting (`promptTokenCount - cachedContentTokenCount`)
 */

import { asFiniteNumber, asNonEmptyString, isRecord } from '../http.js';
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
import type { ReasoningEffort } from '../../shared/catalog.js';

export const GEMINI_CONTENTS_PATH = '/v1/contents';

const PROTECTED_KEYS = new Set([
  'model',
  'stream',
  'contents',
  'systemInstruction',
  'tools',
  'toolConfig',
  'generationConfig',
]);

const PROTECTED_GENERATION_KEYS = new Set([
  'maxOutputTokens',
  'temperature',
  'stopSequences',
  'thinkingConfig',
]);

interface GeminiInlineData {
  readonly mimeType: string;
  readonly data: string;
}

type GeminiPart =
  | { text: string; thought?: true; thoughtSignature?: string }
  | { inlineData: GeminiInlineData; thought?: true; thoughtSignature?: string }
  | {
      functionCall: { id?: string; name: string; args: Record<string, unknown> };
      thoughtSignature?: string;
    }
  | {
      functionResponse: {
        id?: string;
        name: string;
        response: Record<string, unknown>;
        parts?: Array<{ inlineData: GeminiInlineData }>;
      };
    };

interface GeminiContent {
  role: 'user' | 'model';
  parts: GeminiPart[];
}

interface GeminiReplayPayload {
  readonly protocol: 'gemini';
  readonly parts: readonly GeminiPart[];
}

function isEmptyObjectSchema(schema: Record<string, unknown>): boolean {
  if (schema.type !== 'object') return false;
  const props = schema.properties;
  const hasProps = isRecord(props) && Object.keys(props).length > 0;
  return !hasProps && schema.additionalProperties === undefined;
}

/**
 * Convert JSON Schema to Gemini OpenAPI Schema subset (aligned with `@ai-sdk/google`).
 */
export function convertJsonSchemaToGeminiOpenApiSchema(
  schema: unknown,
  isRoot = true,
): Record<string, unknown> | undefined {
  if (schema === null || schema === undefined) return undefined;
  if (typeof schema === 'boolean') {
    return { type: 'boolean', properties: {} };
  }
  if (!isRecord(schema)) return undefined;

  if (isEmptyObjectSchema(schema)) {
    if (isRoot) return undefined;
    return typeof schema.description === 'string' && schema.description !== ''
      ? { type: 'object', description: schema.description }
      : { type: 'object' };
  }

  const out: Record<string, unknown> = {};
  if (typeof schema.description === 'string' && schema.description !== '') {
    out.description = schema.description;
  }
  if (Array.isArray(schema.required)) {
    const req = schema.required.filter((item): item is string => typeof item === 'string');
    if (req.length > 0) out.required = req;
  }
  if (typeof schema.format === 'string' && schema.format !== '') {
    out.format = schema.format;
  }
  if (schema.const !== undefined) {
    out.enum = [schema.const];
  }

  if (Array.isArray(schema.type)) {
    const hasNull = schema.type.includes('null');
    const nonNull = schema.type.filter(
      (item): item is string => typeof item === 'string' && item !== 'null',
    );
    if (nonNull.length === 0) {
      out.type = 'null';
    } else if (nonNull.length === 1) {
      out.type = nonNull[0];
      if (hasNull) out.nullable = true;
    } else {
      out.anyOf = nonNull.map((t) => ({ type: t }));
      if (hasNull) out.nullable = true;
    }
  } else if (typeof schema.type === 'string' && schema.type !== '') {
    out.type = schema.type;
  }

  if (Array.isArray(schema.enum)) {
    out.enum = schema.enum;
  }

  if (isRecord(schema.properties)) {
    const props: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(schema.properties)) {
      const converted = convertJsonSchemaToGeminiOpenApiSchema(val, false);
      if (converted !== undefined) props[key] = converted;
    }
    out.properties = props;
  }

  if (schema.items !== undefined) {
    out.items = Array.isArray(schema.items)
      ? schema.items
          .map((item) => convertJsonSchemaToGeminiOpenApiSchema(item, false))
          .filter((item): item is Record<string, unknown> => item !== undefined)
      : convertJsonSchemaToGeminiOpenApiSchema(schema.items, false);
  }

  if (Array.isArray(schema.allOf)) {
    const allOf = schema.allOf
      .map((item) => convertJsonSchemaToGeminiOpenApiSchema(item, false))
      .filter((item): item is Record<string, unknown> => item !== undefined);
    if (allOf.length > 0) out.allOf = allOf;
  }

  if (Array.isArray(schema.anyOf)) {
    const hasNull = schema.anyOf.some((item) => isRecord(item) && item.type === 'null');
    const nonNull = schema.anyOf.filter((item) => !(isRecord(item) && item.type === 'null'));
    if (hasNull && nonNull.length === 1) {
      const converted = convertJsonSchemaToGeminiOpenApiSchema(nonNull[0], false);
      if (converted !== undefined) {
        out.nullable = true;
        Object.assign(out, converted);
      }
    } else {
      const converted = nonNull
        .map((item) => convertJsonSchemaToGeminiOpenApiSchema(item, false))
        .filter((item): item is Record<string, unknown> => item !== undefined);
      if (converted.length > 0) {
        out.anyOf = converted;
        if (hasNull) out.nullable = true;
      }
    }
  }

  if (Array.isArray(schema.oneOf)) {
    const oneOf = schema.oneOf
      .map((item) => convertJsonSchemaToGeminiOpenApiSchema(item, false))
      .filter((item): item is Record<string, unknown> => item !== undefined);
    if (oneOf.length > 0) out.oneOf = oneOf;
  }

  if (typeof schema.minLength === 'number' && Number.isFinite(schema.minLength)) {
    out.minLength = schema.minLength;
  }

  return out;
}

function parseToolInput(rawArgs: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(rawArgs);
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function extractReplayParts(replayState: unknown): readonly GeminiPart[] | undefined {
  if (!isRecord(replayState)) return undefined;
  // Unwrap DSH ReplayEnvelope `{ response: ... }` if present, or accept direct payload.
  const payload = isRecord(replayState.response) ? replayState.response : replayState;
  if (payload.protocol !== 'gemini' || !Array.isArray(payload.parts) || payload.parts.length === 0) {
    return undefined;
  }
  const parts: GeminiPart[] = [];
  for (const item of payload.parts) {
    if (!isRecord(item)) continue;
    if (typeof item.text === 'string') {
      const sig = asNonEmptyString(item.thoughtSignature);
      parts.push({
        text: item.text,
        ...(item.thought === true ? { thought: true as const } : {}),
        ...(sig !== null ? { thoughtSignature: sig } : {}),
      });
    } else if (isRecord(item.functionCall)) {
      const name = asNonEmptyString(item.functionCall.name);
      if (name === null) continue;
      const id = asNonEmptyString(item.functionCall.id);
      const args = isRecord(item.functionCall.args) ? { ...item.functionCall.args } : {};
      const sig = asNonEmptyString(item.thoughtSignature);
      parts.push({
        functionCall: {
          ...(id !== null ? { id } : {}),
          name,
          args,
        },
        ...(sig !== null ? { thoughtSignature: sig } : {}),
      });
    }
  }
  return parts.length > 0 ? parts : undefined;
}

function encodeContentParts(parts: readonly DriverContentPart[]): GeminiPart[] {
  const out: GeminiPart[] = [];
  for (const part of parts) {
    if (part.type === 'text') {
      if (part.text !== '') out.push({ text: part.text });
    } else {
      out.push({
        inlineData: {
          mimeType: part.mediaType,
          data: part.base64Data,
        },
      });
    }
  }
  return out;
}

function encodeMessages(messages: readonly DriverMessage[]): {
  readonly systemInstruction?: { readonly parts: ReadonlyArray<{ readonly text: string }> };
  readonly contents: GeminiContent[];
} {
  const systemParts: string[] = [];
  const contents: GeminiContent[] = [];
  const toolNameById = new Map<string, string>();

  const pushRole = (role: 'user' | 'model', parts: readonly GeminiPart[]) => {
    if (parts.length === 0) return;
    const prev = contents[contents.length - 1];
    if (prev !== undefined && prev.role === role) {
      prev.parts.push(...parts);
    } else {
      contents.push({ role, parts: [...parts] });
    }
  };

  for (const msg of messages) {
    if (msg.role === 'system') {
      if (msg.text !== '') systemParts.push(msg.text);
      continue;
    }

    if (msg.role === 'user') {
      pushRole('user', encodeContentParts(msg.parts));
      continue;
    }

    if (msg.role === 'assistant') {
      for (const tc of msg.toolCalls) {
        if (tc.id !== '' && tc.name !== '') {
          toolNameById.set(tc.id, tc.name);
        }
      }

      const replayed = extractReplayParts(msg.replayState);
      if (replayed !== undefined) {
        for (const part of replayed) {
          if ('functionCall' in part && part.functionCall.id) {
            toolNameById.set(part.functionCall.id, part.functionCall.name);
          }
        }
        pushRole('model', replayed);
        continue;
      }

      const parts: GeminiPart[] = [];
      if (msg.text !== '') {
        parts.push({ text: msg.text });
      }
      for (const tc of msg.toolCalls) {
        parts.push({
          functionCall: {
            ...(tc.id !== '' ? { id: tc.id } : {}),
            name: tc.name,
            args: parseToolInput(tc.arguments),
          },
        });
      }
      pushRole('model', parts);
      continue;
    }

    if (msg.role === 'tool') {
      const name = toolNameById.get(msg.toolCallId) ?? 'tool';
      const texts: string[] = [];
      const inlineParts: Array<{ inlineData: GeminiInlineData }> = [];
      for (const part of msg.parts) {
        if (part.type === 'text') {
          if (part.text !== '') texts.push(part.text);
        } else {
          inlineParts.push({
            inlineData: {
              mimeType: part.mediaType,
              data: part.base64Data,
            },
          });
        }
      }
      const content =
        texts.length > 0
          ? texts.join('\n')
          : msg.isError === true
            ? 'Tool execution failed.'
            : 'Tool executed successfully.';
      pushRole('user', [
        {
          functionResponse: {
            ...(msg.toolCallId !== '' ? { id: msg.toolCallId } : {}),
            name,
            response: {
              name,
              content,
              ...(msg.isError === true ? { isError: true } : {}),
            },
            ...(inlineParts.length > 0 ? { parts: inlineParts } : {}),
          },
        },
      ]);
    }
  }

  return {
    ...(systemParts.length > 0
      ? { systemInstruction: { parts: [{ text: systemParts.join('\n\n') }] } }
      : {}),
    contents,
  };
}

function buildThinkingConfig(
  model: string,
  isReasoning: boolean,
  effort: ReasoningEffort | undefined,
): Record<string, unknown> | undefined {
  if (!isReasoning) return undefined;
  const lower = model.toLowerCase();
  const isGemini25 = lower.includes('2.5');

  if (isGemini25) {
    switch (effort) {
      case 'none':
        return { includeThoughts: false, thinkingBudget: 0 };
      case 'minimal':
      case 'low':
        return { includeThoughts: true, thinkingBudget: 4096 };
      case 'medium':
        return { includeThoughts: true, thinkingBudget: 8192 };
      case 'xhigh':
      case 'max':
        return { includeThoughts: true, thinkingBudget: 24576 };
      case 'high':
      default:
        return { includeThoughts: true, thinkingBudget: 16000 };
    }
  }

  // Gemini 3+ (`thinkingLevel`: 'minimal' | 'low' | 'medium' | 'high')
  switch (effort) {
    case 'none':
      return { includeThoughts: false, thinkingLevel: 'minimal' };
    case 'minimal':
      return { includeThoughts: true, thinkingLevel: 'minimal' };
    case 'low':
      return { includeThoughts: true, thinkingLevel: 'low' };
    case 'medium':
      return { includeThoughts: true, thinkingLevel: 'medium' };
    case 'high':
    case 'xhigh':
    case 'max':
    default:
      return { includeThoughts: true, thinkingLevel: 'high' };
  }
}

function toNonNegInt(value: unknown): number | undefined {
  const n = asFiniteNumber(value);
  return n !== null && n >= 0 ? Math.round(n) : undefined;
}

function parseGeminiUsage(raw: unknown): NormalizedUsage | null {
  if (!isRecord(raw)) return null;
  const promptTotal = toNonNegInt(raw.promptTokenCount);
  const candidates = toNonNegInt(raw.candidatesTokenCount);
  const thoughts = toNonNegInt(raw.thoughtsTokenCount);
  const cached = toNonNegInt(raw.cachedContentTokenCount);
  const total = toNonNegInt(raw.totalTokenCount);

  if (
    promptTotal === undefined &&
    candidates === undefined &&
    thoughts === undefined &&
    total === undefined
  ) {
    return null;
  }

  const rawPrompt = promptTotal ?? 0;
  const cacheRead = Math.min(cached ?? 0, rawPrompt);
  const inputTokens = Math.max(0, rawPrompt - cacheRead);
  const outputTokens = (candidates ?? 0) + (thoughts ?? 0);
  const totalTokens = total ?? rawPrompt + outputTokens;

  return {
    inputTokens,
    outputTokens,
    totalTokens,
    ...(cacheRead > 0 ? { cacheReadTokens: cacheRead } : {}),
    ...(thoughts !== undefined && thoughts > 0 ? { reasoningTokens: thoughts } : {}),
  };
}

function mapGeminiFinishReason(
  finishReason: string | null,
  hasToolCalls: boolean,
): DriverFinishReason {
  if (finishReason === 'MAX_TOKENS') return 'max-tokens';
  if (hasToolCalls) return 'tool-calls';
  return 'stop';
}

function serializeFunctionCallArgs(args: unknown): string {
  if (typeof args === 'string') return args === '' ? '{}' : args;
  if (isRecord(args)) return JSON.stringify(args);
  return '{}';
}

export const geminiGenerateContentDriver: ProtocolDriver = {
  protocol: 'gemini',

  encodeRequest(input: DriverRequestInput): DriverEncodedRequest {
    const { systemInstruction, contents } = encodeMessages(input.messages);

    const generationConfig: Record<string, unknown> = {};
    if (isRecord(input.modelParams) && isRecord(input.modelParams.generationConfig)) {
      for (const [k, v] of Object.entries(input.modelParams.generationConfig)) {
        if (!PROTECTED_GENERATION_KEYS.has(k) && v !== undefined) {
          generationConfig[k] = v;
        }
      }
    }
    if (typeof input.maxOutputTokens === 'number' && input.maxOutputTokens > 0) {
      generationConfig.maxOutputTokens = input.maxOutputTokens;
    }
    if (typeof input.temperature === 'number' && Number.isFinite(input.temperature)) {
      generationConfig.temperature = input.temperature;
    }
    if (Array.isArray(input.stop) && input.stop.length > 0) {
      generationConfig.stopSequences = [...input.stop];
    }
    const thinkingConfig = buildThinkingConfig(
      input.model,
      input.isReasoning,
      input.reasoningEffort,
    );
    if (thinkingConfig !== undefined) {
      generationConfig.thinkingConfig = thinkingConfig;
    }

    const body: Record<string, unknown> = {
      model: input.model,
      stream: true,
      ...(systemInstruction !== undefined ? { systemInstruction } : {}),
      contents,
    };

    if (Object.keys(generationConfig).length > 0) {
      body.generationConfig = generationConfig;
    }

    if (input.tools.length > 0) {
      body.tools = [
        {
          functionDeclarations: input.tools.map((tool) => {
            const parameters = convertJsonSchemaToGeminiOpenApiSchema(tool.parameters, true);
            return {
              name: tool.name,
              description: tool.description,
              ...(parameters !== undefined ? { parameters } : {}),
            };
          }),
        },
      ];
    }

    if (isRecord(input.modelParams)) {
      for (const [k, v] of Object.entries(input.modelParams)) {
        if (!PROTECTED_KEYS.has(k) && v !== undefined && !(k in body)) {
          body[k] = v;
        }
      }
    }

    return {
      path: GEMINI_CONTENTS_PATH,
      headers: {},
      body,
    };
  },

  createStreamParser(): DriverStreamParser {
    let nextToolSlot = 0;
    let hasToolCalls = false;
    let latestUsage: NormalizedUsage | null = null;
    let finishReason: DriverFinishReason | null = null;
    let finished = false;
    let hasThoughtSignature = false;
    const replayParts: GeminiPart[] = [];

    const appendTextReplay = (text: string, thought: boolean, signature: string | null) => {
      if (signature !== null) hasThoughtSignature = true;
      const prev = replayParts[replayParts.length - 1];
      if (
        prev !== undefined &&
        'text' in prev &&
        Boolean(prev.thought) === thought &&
        (signature === null || prev.thoughtSignature === undefined || prev.thoughtSignature === signature)
      ) {
        prev.text += text;
        if (signature !== null) prev.thoughtSignature = signature;
        return;
      }
      if (text !== '' || signature !== null) {
        replayParts.push({
          text,
          ...(thought ? { thought: true as const } : {}),
          ...(signature !== null ? { thoughtSignature: signature } : {}),
        });
      }
    };

    const buildReplayState = (): GeminiReplayPayload | undefined => {
      if (!hasThoughtSignature || replayParts.length === 0) return undefined;
      return {
        protocol: 'gemini',
        parts: replayParts,
      };
    };

    return {
      push(event: SseEvent): DriverStreamEvent[] {
        const raw = event.data.trim();
        if (raw === '' || raw === '[DONE]') return [];

        let parsed: unknown;
        try {
          parsed = JSON.parse(raw);
        } catch {
          return [];
        }
        if (!isRecord(parsed)) return [];

        if (isRecord(parsed.error)) {
          const err = parsed.error;
          const status = asFiniteNumber(err.code) ?? undefined;
          const message = asNonEmptyString(err.message) ?? 'Gemini upstream stream error';
          const code = asNonEmptyString(err.status) ?? undefined;
          return [
            {
              kind: 'error',
              error: {
                ...(status !== undefined ? { status } : {}),
                message,
                ...(code !== undefined ? { code } : {}),
              },
            },
          ];
        }

        const out: DriverStreamEvent[] = [];

        const usage = parseGeminiUsage(parsed.usageMetadata);
        if (usage !== null) {
          latestUsage = usage;
          out.push({ kind: 'usage', usage });
        }

        const candidates = Array.isArray(parsed.candidates) ? parsed.candidates : [];
        const first = isRecord(candidates[0]) ? candidates[0] : null;
        if (first === null) return out;

        const content = isRecord(first.content) ? first.content : null;
        const parts = content !== null && Array.isArray(content.parts) ? content.parts : [];

        for (const rawPart of parts) {
          if (!isRecord(rawPart)) continue;
          const signature = asNonEmptyString(rawPart.thoughtSignature);

          if (typeof rawPart.text === 'string') {
            const isThought = rawPart.thought === true;
            appendTextReplay(rawPart.text, isThought, signature);
            if (rawPart.text.length > 0) {
              out.push({
                kind: isThought ? 'reasoning-delta' : 'text-delta',
                text: rawPart.text,
              });
            }
            continue;
          }

          if (isRecord(rawPart.functionCall)) {
            const fc = rawPart.functionCall;
            const name = asNonEmptyString(fc.name);
            if (name === null) continue;
            const slotIndex = nextToolSlot++;
            const id = asNonEmptyString(fc.id) ?? `gemini_call_${slotIndex}`;
            const argsJson = serializeFunctionCallArgs(fc.args);
            const argsObj = isRecord(fc.args) ? { ...fc.args } : parseToolInput(argsJson);

            if (signature !== null) hasThoughtSignature = true;
            replayParts.push({
              functionCall: { id, name, args: argsObj },
              ...(signature !== null ? { thoughtSignature: signature } : {}),
            });

            hasToolCalls = true;
            out.push({
              kind: 'tool-call-delta',
              slotIndex,
              id,
              name,
              argumentsDelta: argsJson,
            });
          }
        }

        const rawFinish = asNonEmptyString(first.finishReason);
        if (rawFinish !== null) {
          if (rawFinish === 'MALFORMED_FUNCTION_CALL' && !hasToolCalls && replayParts.length === 0) {
            out.push({
              kind: 'error',
              error: {
                message: asNonEmptyString(first.finishMessage) ?? 'Gemini returned MALFORMED_FUNCTION_CALL',
                code: 'MALFORMED_FUNCTION_CALL',
              },
            });
            finished = true;
            return out;
          }
          finishReason = mapGeminiFinishReason(rawFinish, hasToolCalls);
        }

        return out;
      },

      finish(): DriverStreamEvent[] {
        if (finished) return [];
        finished = true;
        const out: DriverStreamEvent[] = [];
        if (latestUsage !== null) {
          out.push({ kind: 'usage', usage: latestUsage });
        }
        if (finishReason !== null) {
          const replayState = buildReplayState();
          out.push({
            kind: 'finish',
            reason: finishReason,
            ...(replayState !== undefined ? { replayState } : {}),
          });
        }
        return out;
      },
    };
  },
};
