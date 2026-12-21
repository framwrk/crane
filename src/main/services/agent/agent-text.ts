/** Most text one read_file or write_file call carries. */
export const AGENT_TEXT_MAX_BYTES = 512 * 1024;
/** read_file reads from the start of the file, so a range must end within this. */
export const AGENT_READ_MAX_END = 8 * 1024 * 1024;

export interface TextRange {
  offset: number;
  length: number;
}

/** Clamp a requested range to the file and the read limits. */
export function textRange(size: number, offset = 0, length?: number): TextRange {
  if (!Number.isInteger(offset) || offset < 0) throw new Error("offset must be a whole number of bytes, 0 or more.");
  if (length !== undefined && (!Number.isInteger(length) || length < 1)) {
    throw new Error("length must be a whole number of bytes, 1 or more.");
  }
  if (offset > 0 && offset >= size) throw new Error(`offset ${offset} is past the end of the file (${size} bytes).`);
  const wanted = Math.min(length ?? AGENT_TEXT_MAX_BYTES, AGENT_TEXT_MAX_BYTES, Math.max(0, size - offset));
  if (offset + wanted > AGENT_READ_MAX_END) {
    throw new Error(
      `Crane reads text only within the first ${AGENT_READ_MAX_END / 1024 / 1024} MB of a file. Download it to read further.`,
    );
  }
  return { offset, length: wanted };
}

function isContinuation(byte: number): boolean {
  return (byte & 0xc0) === 0x80;
}

/** Bytes a UTF-8 sequence starting with this lead byte takes, or 0 if it isn't a lead byte. */
function sequenceLength(lead: number): number {
  if (lead < 0x80) return 1;
  if ((lead & 0xe0) === 0xc0) return 2;
  if ((lead & 0xf0) === 0xe0) return 3;
  if ((lead & 0xf8) === 0xf0) return 4;
  return 0;
}

export interface DecodedText {
  text: string;
  /** Where the returned text starts, after skipping a partial character. */
  offset: number;
  /** Bytes the text covers; the next range starts at offset + bytes. */
  bytes: number;
}

/**
 * Decode a slice of a file as UTF-8. A character cut by the slice edges is
 * left out, so ranges can be read one after another. Throws when the bytes
 * aren't text: a NUL byte or invalid UTF-8.
 */
export function decodeTextSlice(slice: Uint8Array, offset: number, atEnd: boolean): DecodedText {
  let start = 0;
  if (offset > 0) while (start < slice.length && start < 3 && isContinuation(slice[start])) start++;
  let end = slice.length;
  if (!atEnd) {
    // Drop a trailing character whose remaining bytes lie past the slice.
    for (let back = 1; back <= 4 && end - back >= start; back++) {
      const byte = slice[end - back];
      if (isContinuation(byte)) continue;
      const need = sequenceLength(byte);
      if (need > back) end -= back;
      break;
    }
  }
  const body = slice.subarray(start, end);
  if (body.includes(0)) throw new Error("NOT_TEXT");
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(body);
  } catch {
    throw new Error("NOT_TEXT");
  }
  return { text, offset: offset + start, bytes: end - start };
}

export function isNotTextError(err: unknown): boolean {
  return err instanceof Error && err.message === "NOT_TEXT";
}
