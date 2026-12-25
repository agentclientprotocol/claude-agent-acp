/**
 * How long a thinking block can be open and still be narration. Narration
 * arrives in one burst, from the start of its block to its signature: 1 ms at
 * the median and 72 ms at most in 1,114 blocks. Reasoning opens its block and
 * then takes time: its first text came 776 ms after the start at the earliest
 * (measured with Claude Code 2.1.355 and `thinking.display: "summarized"`).
 */
export const NARRATION_BLOCK_MS = 250;

/**
 * Whether a thinking block is narration: the server's summary of the prose
 * Claude wrote between tool calls, sent in place of a text block. Claude
 * Code's terminal UI draws it as the reply, not as thinking, and so does the
 * adapter. Shared by the v1 core and the v2 core.
 *
 * Read the way Claude Code reads it: the signature is a base64 protobuf
 * message whose field 2 holds a header in its field 1, and field 8 of the
 * header names the kind of the block ("narration", or "thinking" for the
 * model's reasoning). A live assistant frame also lists these blocks in
 * `narration_block_indexes`, but a stored message has no such list, so the
 * signature decides for both and a `session/load` replay shows what the live
 * turn showed.
 */
export function isNarration(block: { type: string; signature?: string }): boolean {
  let kind: Buffer = Buffer.from(block.signature ?? "", "base64");
  for (const field of [2, 1, 8]) kind = bytesField(kind, field);
  return kind.toString() === "narration";
}

/** The first length-delimited field `field` of the protobuf `message`, empty when none is found. */
function bytesField(message: Buffer, field: number): Buffer {
  let pos = 0;
  const varint = () => {
    let value = 0;
    for (let shift = 0; pos < message.length; shift += 7) {
      const byte = message[pos++]!;
      value += (byte & 0x7f) * 2 ** shift;
      if (byte < 0x80) break;
    }
    return value;
  };
  while (pos < message.length) {
    const key = varint();
    if (key % 8 === 0) {
      varint();
    } else if (key % 8 === 2) {
      const length = varint();
      if (key >> 3 === field) return message.subarray(pos, pos + length);
      pos += length;
    } else {
      break;
    }
  }
  return Buffer.alloc(0);
}
