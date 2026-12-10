import type { FeishuFrameHeader, FeishuProtoFrame } from "./types.js";

const WIRE_VARINT = 0;
const WIRE_64BIT = 1;
const WIRE_LENGTH_DELIMITED = 2;
const WIRE_32BIT = 5;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8");

function writeVarint(out: number[], value: bigint): void {
  let v = BigInt.asUintN(64, value);
  while (v >= 0x80n) {
    out.push(Number((v & 0x7fn) | 0x80n));
    v >>= 7n;
  }
  out.push(Number(v));
}

function writeInt32Varint(out: number[], value: number): void {
  // Protobuf int32 negative values are encoded as 64-bit two's complement varints
  const big = value < 0 ? BigInt.asUintN(64, BigInt(value)) : BigInt(value >>> 0);
  writeVarint(out, big);
}

function writeTag(out: number[], fieldNumber: number, wireType: number): void {
  writeVarint(out, BigInt((fieldNumber << 3) | wireType));
}

function writeBytesField(out: number[], fieldNumber: number, bytes: Uint8Array): void {
  writeTag(out, fieldNumber, WIRE_LENGTH_DELIMITED);
  writeVarint(out, BigInt(bytes.byteLength));
  for (let i = 0; i < bytes.byteLength; i += 1) {
    out.push(bytes[i]);
  }
}

function writeStringField(out: number[], fieldNumber: number, text: string): void {
  writeBytesField(out, fieldNumber, textEncoder.encode(text));
}

function encodeHeader(header: FeishuFrameHeader): Uint8Array {
  const buf: number[] = [];
  writeStringField(buf, 1, header.key);
  writeStringField(buf, 2, header.value);
  return Uint8Array.from(buf);
}

/**
 * Encode a pbbp2.Frame compatible with Feishu / Lark WebSocket long-connection protocol.
 */
export function encodeFeishuFrame(frame: FeishuProtoFrame): Uint8Array {
  const out: number[] = [];

  // Required fields in pbbp2.Frame (always emitted just like @larksuiteoapi/node-sdk)
  writeTag(out, 1, WIRE_VARINT);
  writeVarint(out, frame.SeqID);

  writeTag(out, 2, WIRE_VARINT);
  writeVarint(out, frame.LogID);

  writeTag(out, 3, WIRE_VARINT);
  writeInt32Varint(out, frame.service);

  writeTag(out, 4, WIRE_VARINT);
  writeInt32Varint(out, frame.method);

  if (frame.headers && frame.headers.length > 0) {
    for (const header of frame.headers) {
      writeBytesField(out, 5, encodeHeader(header));
    }
  }

  if (frame.payloadEncoding !== undefined) {
    writeStringField(out, 6, frame.payloadEncoding);
  }
  if (frame.payloadType !== undefined) {
    writeStringField(out, 7, frame.payloadType);
  }
  if (frame.payload !== undefined) {
    writeBytesField(out, 8, frame.payload);
  }
  if (frame.LogIDNew !== undefined) {
    writeStringField(out, 9, frame.LogIDNew);
  }

  return Uint8Array.from(out);
}

class ProtoReader {
  private readonly buf: Uint8Array;
  pos: number;
  readonly end: number;

  constructor(buf: Uint8Array, start = 0, end = buf.byteLength) {
    this.buf = buf;
    this.pos = start;
    this.end = end;
  }

  readVarint(): bigint {
    let result = 0n;
    let shift = 0n;
    while (this.pos < this.end) {
      const byte = this.buf[this.pos++];
      result |= BigInt(byte & 0x7f) << shift;
      if ((byte & 0x80) === 0) {
        return result;
      }
      shift += 7n;
      if (shift > 70n) {
        throw new Error("Invalid protobuf varint: overflow");
      }
    }
    throw new Error("Unexpected EOF while reading protobuf varint");
  }

  readInt32(): number {
    const val = this.readVarint();
    return Number(BigInt.asIntN(32, val));
  }

  readUint32(): number {
    const val = this.readVarint();
    return Number(BigInt.asUintN(32, val));
  }

  readBytes(): Uint8Array {
    const len = this.readUint32();
    if (this.pos + len > this.end) {
      throw new Error("Unexpected EOF while reading protobuf bytes");
    }
    const slice = this.buf.subarray(this.pos, this.pos + len);
    this.pos += len;
    return slice;
  }

  readString(): string {
    return textDecoder.decode(this.readBytes());
  }

  skip(wireType: number): void {
    switch (wireType) {
      case WIRE_VARINT:
        this.readVarint();
        return;
      case WIRE_64BIT:
        if (this.pos + 8 > this.end) {
          throw new Error("Unexpected EOF while skipping 64-bit field");
        }
        this.pos += 8;
        return;
      case WIRE_LENGTH_DELIMITED: {
        const len = this.readUint32();
        if (this.pos + len > this.end) {
          throw new Error("Unexpected EOF while skipping length-delimited field");
        }
        this.pos += len;
        return;
      }
      case WIRE_32BIT:
        if (this.pos + 4 > this.end) {
          throw new Error("Unexpected EOF while skipping 32-bit field");
        }
        this.pos += 4;
        return;
      default:
        throw new Error(`Unsupported protobuf wire type: ${wireType}`);
    }
  }
}

function decodeHeader(bytes: Uint8Array): FeishuFrameHeader {
  const reader = new ProtoReader(bytes);
  let key = "";
  let value = "";
  while (reader.pos < reader.end) {
    const tag = reader.readUint32();
    const fieldNumber = tag >>> 3;
    const wireType = tag & 0x07;
    if (fieldNumber === 1 && wireType === WIRE_LENGTH_DELIMITED) {
      key = reader.readString();
    } else if (fieldNumber === 2 && wireType === WIRE_LENGTH_DELIMITED) {
      value = reader.readString();
    } else {
      reader.skip(wireType);
    }
  }
  return { key, value };
}

/**
 * Decode a pbbp2.Frame binary payload received from Feishu / Lark WebSocket long connection.
 */
export function decodeFeishuFrame(input: Uint8Array): FeishuProtoFrame {
  const reader = new ProtoReader(input);
  const frame: FeishuProtoFrame = {
    SeqID: 0n,
    LogID: 0n,
    service: 0,
    method: 0,
    headers: [],
  };

  while (reader.pos < reader.end) {
    const tag = reader.readUint32();
    const fieldNumber = tag >>> 3;
    const wireType = tag & 0x07;

    switch (fieldNumber) {
      case 1:
        if (wireType !== WIRE_VARINT) {
          reader.skip(wireType);
        } else {
          frame.SeqID = reader.readVarint();
        }
        break;
      case 2:
        if (wireType !== WIRE_VARINT) {
          reader.skip(wireType);
        } else {
          frame.LogID = reader.readVarint();
        }
        break;
      case 3:
        if (wireType !== WIRE_VARINT) {
          reader.skip(wireType);
        } else {
          frame.service = reader.readInt32();
        }
        break;
      case 4:
        if (wireType !== WIRE_VARINT) {
          reader.skip(wireType);
        } else {
          frame.method = reader.readInt32();
        }
        break;
      case 5:
        if (wireType !== WIRE_LENGTH_DELIMITED) {
          reader.skip(wireType);
        } else {
          frame.headers.push(decodeHeader(reader.readBytes()));
        }
        break;
      case 6:
        if (wireType !== WIRE_LENGTH_DELIMITED) {
          reader.skip(wireType);
        } else {
          frame.payloadEncoding = reader.readString();
        }
        break;
      case 7:
        if (wireType !== WIRE_LENGTH_DELIMITED) {
          reader.skip(wireType);
        } else {
          frame.payloadType = reader.readString();
        }
        break;
      case 8:
        if (wireType !== WIRE_LENGTH_DELIMITED) {
          reader.skip(wireType);
        } else {
          frame.payload = Uint8Array.from(reader.readBytes());
        }
        break;
      case 9:
        if (wireType !== WIRE_LENGTH_DELIMITED) {
          reader.skip(wireType);
        } else {
          frame.LogIDNew = reader.readString();
        }
        break;
      default:
        reader.skip(wireType);
        break;
    }
  }

  return frame;
}
