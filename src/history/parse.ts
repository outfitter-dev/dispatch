export interface HistoryItem {
  timestamp: string | null;
  kind: 'user' | 'assistant' | 'tool_call' | 'tool_result' | 'system';
  text: string;
  tool: string | null;
  filePath: string | null;
  truncated: boolean;
}

interface ParsedHistoryLine {
  nativeId?: string;
  items: HistoryItem[];
  malformed: boolean;
}

type ObjectValue = Record<string, unknown>;
const object = (value: unknown): ObjectValue =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as ObjectValue)
    : {};

const string = (value: unknown): string | null =>
  typeof value === 'string' ? value : null;

const timestamp = (value: unknown): string | null => {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T/u.test(value)) {
    return null;
  }
  const time = Date.parse(value);
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
};

const nativeId = (value: unknown): string | undefined =>
  typeof value === 'string' &&
  /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,255}$/u.test(value)
    ? value
    : undefined;

const parseObject = (value: unknown): ObjectValue => {
  if (typeof value !== 'string') {
    return object(value);
  }
  try {
    return object(JSON.parse(value));
  } catch {
    return {};
  }
};

const argumentText = (value: unknown): string => {
  if (typeof value === 'string') {
    return value;
  }
  return value !== null && typeof value === 'object'
    ? JSON.stringify(value)
    : '';
};

// Tool results can contain image and other binary blocks. Read only their
// declared text blocks, never stringify the rest of the provider payload.
const textContent = (value: unknown): string => {
  if (typeof value === 'string') {
    return value;
  }
  if (!Array.isArray(value)) {
    return '';
  }
  let content = '';
  for (const entry of value) {
    const block = object(entry);
    if (
      (block.type === 'text' ||
        block.type === 'output_text' ||
        block.type === 'input_text') &&
      typeof block.text === 'string'
    ) {
      content += `${content ? '\n' : ''}${block.text}`;
      if (content.length > 4096) {
        break;
      }
    }
  }
  return content;
};

const item = (
  kind: HistoryItem['kind'],
  text: string,
  at: string | null,
  tool: unknown = null,
  path: unknown = null
): HistoryItem => {
  const toolName = string(tool);
  const filePath = string(path);
  return {
    filePath: filePath?.slice(0, 1024) ?? null,
    kind,
    text: text.slice(0, 4096),
    timestamp: at,
    tool: toolName?.slice(0, 128) ?? null,
    truncated:
      text.length > 4096 ||
      (toolName?.length ?? 0) > 128 ||
      (filePath?.length ?? 0) > 1024,
  };
};

const toolCall = (
  args: unknown,
  name: unknown,
  at: string | null
): HistoryItem => {
  const input = parseObject(args);
  return item(
    'tool_call',
    argumentText(args),
    at,
    name,
    input.file_path ?? input.path ?? input.target_file
  );
};

const messageKind = (role: unknown): HistoryItem['kind'] | null => {
  if (role === 'user' || role === 'assistant' || role === 'system') {
    return role;
  }
  return role === 'developer' ? 'system' : null;
};

const messageItems = (
  message: ObjectValue,
  at: string | null
): HistoryItem[] => {
  const kind = messageKind(message.role);
  if (kind === null || message.channel === 'analysis') {
    return [];
  }
  if (typeof message.content === 'string') {
    return message.content ? [item(kind, message.content, at)] : [];
  }
  if (!Array.isArray(message.content)) {
    return [];
  }
  const items: HistoryItem[] = [];
  for (const entry of message.content) {
    const block = object(entry);
    if (block.type === 'tool_use') {
      items.push(toolCall(block.input, block.name, at));
    } else if (block.type === 'tool_result') {
      const text = textContent(block.content);
      if (text) {
        items.push(item('tool_result', text, at));
      }
    } else if (
      block.type === 'text' ||
      block.type === 'input_text' ||
      block.type === 'output_text'
    ) {
      const text = string(block.text);
      if (text) {
        items.push(item(kind, text, at));
      }
    }
    if (items.length === 64) {
      // A bounded item count prevents a single unusually large record from
      // consuming the whole index budget. State loss conservatively.
      const last = items.at(-1);
      if (last !== undefined && message.content.length > 64) {
        last.truncated = true;
      }
      break;
    }
  }
  return items;
};

const codexItems = (record: ObjectValue, at: string | null): HistoryItem[] => {
  // event_msg repeats public messages already present as response_item and
  // can also contain internal agent reasoning. Only canonical items enter.
  if (record.type !== 'response_item') {
    return record.role === undefined ? [] : messageItems(record, at);
  }
  const payload = object(record.payload);
  if (payload.type === 'function_call' || payload.type === 'custom_tool_call') {
    return [toolCall(payload.arguments ?? payload.input, payload.name, at)];
  }
  if (
    payload.type === 'function_call_output' ||
    payload.type === 'custom_tool_call_output'
  ) {
    const text = textContent(payload.output);
    return text ? [item('tool_result', text, at)] : [];
  }
  return payload.type === undefined || payload.type === 'message'
    ? messageItems(payload, at)
    : [];
};

/** Normalize one local JSONL record without retaining hidden or binary data. */
export const parseHistoryLine = (
  provider: 'claude' | 'codex',
  line: string
): ParsedHistoryLine => {
  if (!line.trim()) {
    return { items: [], malformed: false };
  }
  if (line.length > 1_048_576) {
    return { items: [], malformed: true };
  }
  let record: ObjectValue;
  try {
    record = object(JSON.parse(line));
  } catch {
    return { items: [], malformed: true };
  }
  const payload = object(record.payload);
  let id = nativeId(record.sessionId);
  if (provider === 'codex') {
    id = record.type === 'session_meta' ? nativeId(payload.id) : undefined;
  }
  const at = timestamp(record.timestamp);
  const message =
    record.message === undefined ? record : object(record.message);
  return {
    ...(id === undefined ? {} : { nativeId: id }),
    items:
      provider === 'codex' ? codexItems(record, at) : messageItems(message, at),
    malformed: false,
  };
};
