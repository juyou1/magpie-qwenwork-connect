/**
 * Incremental RFC-compliant Server-Sent Events (SSE) parser with strict 8 MiB
 * per-event / tail UTF-8 byte ceiling.
 */

import { QwenError, QwenErrorCode } from './errors.js';

export const MAX_SSE_EVENT_BYTES = 8 * 1024 * 1024;

export interface SseEvent {
  readonly event?: string;
  readonly data: string;
}

function exceedsByteLimit(text: string): boolean {
  return text.length * 3 > MAX_SSE_EVENT_BYTES && Buffer.byteLength(text, 'utf8') > MAX_SSE_EVENT_BYTES;
}

function createOverflowError(): QwenError {
  return new QwenError(
    QwenErrorCode.SSE_OVERFLOW,
    `上游单个 SSE 事件超过 ${MAX_SSE_EVENT_BYTES} 字节上限，无法解析。`,
  );
}

export class SseParser {
  private buffer = '';
  private eventName: string | undefined;
  private dataLines: string[] = [];
  private dataBytes = 0;
  private readonly decoder = new TextDecoder('utf-8');
  done = false;

  push(chunk: string | Uint8Array | null | undefined): SseEvent[] {
    if (this.done) return [];
    if (chunk !== undefined && chunk !== null && chunk !== '') {
      this.buffer +=
        typeof chunk === 'string'
          ? chunk
          : this.decoder.decode(chunk, { stream: true });
    }
    return this.drain(false);
  }

  flush(): SseEvent[] {
    if (this.done) return [];
    try {
      const tail = this.decoder.decode();
      if (tail !== '') this.buffer += tail;
    } catch {
      /* already flushed */
    }
    return this.drain(true);
  }

  private drain(atEnd: boolean): SseEvent[] {
    const out: SseEvent[] = [];

    while (!this.done) {
      const nl = this.buffer.indexOf('\n');
      if (nl === -1) break;

      let line = this.buffer.slice(0, nl);
      this.buffer = this.buffer.slice(nl + 1);
      if (line.endsWith('\r')) line = line.slice(0, -1);

      if (exceedsByteLimit(line)) {
        this.abortOverflow();
      }
      this.processLine(line, out);
    }

    if (!this.done && exceedsByteLimit(this.buffer)) {
      this.abortOverflow();
    }

    if (atEnd && !this.done) {
      if (this.buffer !== '') {
        let tail = this.buffer;
        this.buffer = '';
        if (tail.endsWith('\r')) tail = tail.slice(0, -1);
        this.processLine(tail, out);
      }
      this.dispatchEvent(out);
    }

    return out;
  }

  private processLine(line: string, out: SseEvent[]): void {
    if (line === '') {
      this.dispatchEvent(out);
      return;
    }
    if (line.startsWith(':')) return;

    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);

    if (field === 'event') {
      this.eventName = value;
    } else if (field === 'data') {
      this.dataBytes += Buffer.byteLength(value, 'utf8') + 1;
      if (this.dataBytes > MAX_SSE_EVENT_BYTES) {
        this.abortOverflow();
      }
      this.dataLines.push(value);
    }
  }

  private dispatchEvent(out: SseEvent[]): void {
    if (this.dataLines.length === 0) {
      this.eventName = undefined;
      return;
    }
    const data = this.dataLines.join('\n');
    const event = this.eventName;
    this.dataLines = [];
    this.dataBytes = 0;
    this.eventName = undefined;

    if (data === '[DONE]') {
      this.done = true;
      this.buffer = '';
      return;
    }
    if (data === '') return;

    out.push(event !== undefined && event !== '' ? { event, data } : { data });
  }

  private abortOverflow(): never {
    this.buffer = '';
    this.dataLines = [];
    this.dataBytes = 0;
    this.eventName = undefined;
    this.done = true;
    throw createOverflowError();
  }
}
