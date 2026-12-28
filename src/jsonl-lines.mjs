// Line-by-line JSONL reading: a whole transcript can exceed V8's max string length.
import { constants } from 'node:buffer';
import { closeSync, openSync, readSync } from 'node:fs';

const CHUNK_BYTES = 256 * 1024;

/**
 * Calls onLine(line) for every non-empty line, including a last line without a newline.
 * A single line longer than MAX_STRING_LENGTH bytes is skipped. I/O errors propagate.
 * @param {string} filePath
 * @param {(line: string) => void} onLine
 */
export function forEachJsonlLine(filePath, onLine) {
  const fd = openSync(filePath, 'r');
  try {
    const chunk = Buffer.allocUnsafe(CHUNK_BYTES);
    const parts = [];
    let lineBytes = 0;
    let skipping = false;
    const add = (piece) => {
      lineBytes += piece.length;
      if (lineBytes > constants.MAX_STRING_LENGTH) {
        parts.length = 0;
        skipping = true;
      }
    };
    const emit = (tail) => {
      const line = parts.length ? Buffer.concat([...parts, tail]) : tail;
      if (line.length) onLine(line.toString('utf8'));
    };
    for (let bytesRead; (bytesRead = readSync(fd, chunk, 0, CHUNK_BYTES, null)) > 0;) {
      const data = chunk.subarray(0, bytesRead);
      let start = 0;
      for (let newline; (newline = data.indexOf(0x0a, start)) >= 0; start = newline + 1) {
        const piece = data.subarray(start, newline);
        if (!skipping) add(piece);
        if (!skipping) emit(piece);
        parts.length = 0;
        lineBytes = 0;
        skipping = false;
      }
      if (start >= bytesRead || skipping) continue;
      const rest = data.subarray(start);
      add(rest);
      // The chunk buffer is reused by the next read, so keep a copy.
      if (!skipping) parts.push(Buffer.from(rest));
    }
    if (!skipping && parts.length) emit(Buffer.alloc(0));
  } finally {
    closeSync(fd);
  }
}
