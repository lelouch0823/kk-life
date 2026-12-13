/**
 * Server-Sent Events (SSE) 增量解析器
 * 兼容 LF (\n\n) 与 CRLF (\r\n\r\n) 两种事件分隔符、分片流输入及 EOF 尾部事件 flush。
 */

export interface SSEEvent {
  type: string;
  // 业务事件多数为 JSON 对象，亦兼容单测中数字/原始文本解析结果
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  data: any;
}

const SSE_EVENT_DELIMITER = /\r?\n\r?\n/;

export class SSEParser {
  buffer: string;

  constructor() {
    this.buffer = '';
  }

  feed(chunk: string): SSEEvent[] {
    this.buffer += chunk;
    const events: SSEEvent[] = [];

    let match: RegExpExecArray | null;
    while ((match = SSE_EVENT_DELIMITER.exec(this.buffer)) !== null) {
      const eventText = this.buffer.slice(0, match.index);
      this.buffer = this.buffer.slice(match.index + match[0].length);

      if (!eventText.trim()) continue;

      const parsedEvent = this.parseEvent(eventText);
      if (parsedEvent) {
        events.push(parsedEvent);
      }
    }

    return events;
  }

  /**
   * 在流 EOF 时冲刷未以空行结尾的尾部残留事件
   */
  flush(): SSEEvent[] {
    const trailing = this.buffer;
    this.buffer = '';
    if (!trailing.trim()) return [];
    const parsedEvent = this.parseEvent(trailing);
    return parsedEvent ? [parsedEvent] : [];
  }

  parseEvent(text: string): SSEEvent | null {
    let type = 'message';
    let data = '';

    const lines = text.split(/\r?\n/);
    for (const line of lines) {
      if (line.startsWith('event:')) {
        type = line.slice(6).trim();
        if (type.startsWith(' ')) type = type.slice(1);
      } else if (line.startsWith('data:')) {
        let value = line.slice(5);
        if (value.startsWith(' ')) value = value.slice(1);
        data += (data ? '\n' : '') + value;
      }
    }

    if (!data) return null;

    try {
      return { type, data: JSON.parse(data) };
    } catch {
      return { type, data: { raw: data } };
    }
  }

  reset(): void {
    this.buffer = '';
  }
}
