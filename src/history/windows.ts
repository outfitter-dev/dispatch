import { readSync } from 'node:fs';

const HEAD_BYTES = 64 * 1024;
const TAIL_BYTES = 192 * 1024;
const PAGE_BYTES = 256 * 1024;

export interface WindowState {
  /** End of the processed contiguous prefix, including any declared gaps. */
  offset: number;
  /** Start of the already processed suffix. Equal offsets mean byte coverage. */
  tailStart: number;
  size: number;
  /** Start of an emitted final record without a terminating newline. */
  partialLine: number | null;
}

interface WindowLine {
  offset: number;
  line: string;
}

interface WindowResult {
  state: WindowState;
  bytesRead: number;
  lines: WindowLine[];
  /** Skipped oversized record segments. The index retains this across calls. */
  gaps: number;
}

interface Segment {
  bytesRead: number;
  first: number;
  next: number;
  partialLine: number | null;
  lines: WindowLine[];
  gaps: number;
}

const readBytes = (fd: number, start: number, end: number): Buffer => {
  const buffer = Buffer.alloc(end - start);
  const read = readSync(fd, buffer, 0, buffer.length, start);
  if (read !== buffer.length) {
    throw new Error('History file changed during bounded read');
  }
  return buffer;
};

const segment = (
  fd: number,
  start: number,
  end: number,
  size: number,
  skipOversized: boolean,
  tail: boolean
): Segment => {
  const prefix = start === 0 ? 0 : 1;
  const read = readBytes(fd, start - prefix, end);
  const buffer = read.subarray(prefix);
  const aligned = prefix === 0 || read[0] === 10;
  const firstNewline = buffer.indexOf(10);
  let position = aligned ? 0 : firstNewline + 1;
  const result: Segment = {
    bytesRead: read.length,
    first: start + position,
    gaps: !aligned && !tail ? 1 : 0,
    lines: [],
    next: start + position,
    partialLine: null,
  };
  if (!aligned && firstNewline === -1) {
    return {
      ...result,
      first: end,
      next: end,
    };
  }
  const emit = (from: number, to: number) => {
    if (to - from > PAGE_BYTES) {
      result.gaps += 1;
      return;
    }
    const content = buffer.subarray(from, to);
    // CRLF is a record boundary too; offsets always remain byte positions.
    const line = content
      .subarray(0, content.at(-1) === 13 ? -1 : undefined)
      .toString('utf-8');
    if (line.length > 0) {
      result.lines.push({ line, offset: start + from });
    }
  };
  while (position < buffer.length) {
    const newline = buffer.indexOf(10, position);
    if (newline === -1) {
      break;
    }
    emit(position, newline);
    position = newline + 1;
  }
  result.next = start + position;
  if (position === buffer.length) {
    return result;
  }
  if (end === size) {
    emit(position, buffer.length);
    result.partialLine = start + position;
    result.next = end;
  } else if (position === 0 && skipOversized) {
    // An entire continuation budget held no record boundary. Advance and
    // declare the loss; the next pass skips the rest of this same record.
    result.gaps += 1;
    result.next = end;
  }
  return result;
};

const validate = (size: number, previous: WindowState | null) => {
  if (!Number.isSafeInteger(size) || size < 0) {
    throw new Error('Invalid history file size');
  }
  if (
    previous !== null &&
    (previous.size > size ||
      previous.offset < 0 ||
      previous.offset > previous.tailStart ||
      previous.tailStart > previous.size ||
      (previous.partialLine !== null &&
        (previous.partialLine < 0 || previous.partialLine >= previous.size)))
  ) {
    throw new Error('Reset history windows after a replaced or truncated file');
  }
};

/** Read recent records first, then fill the prefix on explicit continuation. */
export const readHistoryWindows = (
  fd: number,
  size: number,
  previous: WindowState | null
): WindowResult => {
  validate(size, previous);
  const state: WindowState =
    previous === null
      ? { offset: 0, partialLine: null, size, tailStart: size }
      : { ...previous, size };
  const result: WindowResult = { bytesRead: 0, gaps: 0, lines: [], state };
  const add = (part: Segment) => {
    result.bytesRead += part.bytesRead;
    result.gaps += part.gaps;
    result.lines.push(...part.lines);
  };
  const append = previous !== null && previous.size < size;
  const wasComplete =
    previous !== null && previous.offset === previous.tailStart;
  if (wasComplete && !append) {
    return result;
  }
  const start = wasComplete
    ? (previous.partialLine ?? previous.size)
    : state.offset;
  const fresh = previous === null || (append && wasComplete);
  if (fresh && size - start <= PAGE_BYTES) {
    const part = segment(fd, start, size, size, true, false);
    add(part);
    state.offset = size;
    state.tailStart = size;
    state.partialLine = part.partialLine;
    return result;
  }
  if (fresh) {
    const head = segment(fd, start, start + HEAD_BYTES, size, false, false);
    add(head);
    state.offset = head.next;
  }
  if (fresh || append) {
    const tail = segment(
      fd,
      Math.max(state.offset, size - TAIL_BYTES),
      size,
      size,
      false,
      true
    );
    add(tail);
    state.tailStart = tail.first;
    state.partialLine = tail.partialLine;
  }
  if (!fresh && state.offset < state.tailStart) {
    const middle = segment(
      fd,
      state.offset,
      Math.min(state.offset + PAGE_BYTES, state.tailStart),
      size,
      true,
      false
    );
    add(middle);
    state.offset = middle.next;
    if (middle.next === size) {
      state.partialLine = middle.partialLine;
    }
  }
  if (state.offset === state.tailStart) {
    state.offset = size;
    state.tailStart = size;
  }
  result.lines.sort((left, right) => left.offset - right.offset);
  return result;
};
