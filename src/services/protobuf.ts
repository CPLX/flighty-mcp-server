// Minimal, bounds-checked wire reader. Unknown fields are retained/skipped,
// never searched as text (nested airport and codeshare UUIDs are not flight IDs).
export type Field = { number: number; value: Buffer | number };

export function fields(data: Buffer): Field[] {
  let offset = 0;
  const varint = (): number => {
    let value = 0;
    let multiplier = 1;
    for (let i = 0; i < 10 && offset < data.length; i++) {
      const byte = data[offset++];
      value += (byte & 127) * multiplier;
      if (!Number.isSafeInteger(value)) throw new Error("Unsafe protobuf integer");
      if (byte < 128) return value;
      multiplier *= 128;
    }
    throw new Error("Truncated protobuf varint");
  };
  const result: Field[] = [];
  while (offset < data.length) {
    const tag = varint();
    const number = Math.floor(tag / 8);
    const wire = tag % 8;
    if (number === 0) throw new Error("Invalid protobuf field");
    if (wire === 0) {
      result.push({ number, value: varint() });
      continue;
    }
    const length = wire === 2 ? varint() : wire === 1 ? 8 : wire === 5 ? 4 : -1;
    if (length < 0 || offset + length > data.length) throw new Error("Malformed protobuf field");
    result.push({ number, value: data.subarray(offset, offset + length) });
    offset += length;
  }
  return result;
}

export function message(data: Buffer, ...path: number[]): Buffer {
  for (const number of path) {
    const value = fields(data).find((field) => field.number === number)?.value;
    if (value === undefined) return Buffer.alloc(0);
    if (!Buffer.isBuffer(value)) throw new Error("Expected protobuf message");
    data = value;
  }
  return data;
}

export function string(data: Buffer, ...path: number[]): string {
  return message(data, ...path).toString("utf8");
}

export function integer(data: Buffer, number: number): number {
  const value = fields(data).find((field) => field.number === number)?.value;
  if (value === undefined) return 0;
  if (typeof value !== "number") throw new Error("Expected protobuf integer");
  return value;
}

export function timestamp(data: Buffer, ...path: number[]): string | null {
  const seconds = integer(message(data, ...path), 1);
  return seconds > 0 ? new Date(seconds * 1000).toISOString() : null;
}
