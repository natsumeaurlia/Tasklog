import { crc32, deflateRawSync } from 'node:zlib';

export interface ZipFile {
  /** The path in the archive, or its raw bytes for a name in another encoding. A name ending in `/` is a folder. */
  name: string | Uint8Array;
  data?: Uint8Array | string;
  /** 0 stores the bytes as they are, 8 deflates them (the default). */
  method?: number;
  /** Sets the flag that says the name is UTF-8 (on by default for a string name). */
  utf8?: boolean;
  /** Sets the encryption flag without encrypting, to test that it is refused. */
  encrypted?: boolean;
  /** Writes the sizes after the data instead of in the local header, as streaming zippers do. */
  dataDescriptor?: boolean;
}

/** Builds a ZIP archive in memory. `zip64` writes ZIP64 records and extra fields for every entry, even small ones. */
export function buildZip(files: readonly ZipFile[], options: { zip64?: boolean } = {}): Uint8Array {
  const zip64 = options.zip64 ?? false;
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;

  for (const file of files) {
    const name = typeof file.name === 'string' ? Buffer.from(file.name, 'utf8') : Buffer.from(file.name);
    const data = typeof file.data === 'string' ? Buffer.from(file.data, 'utf8') : Buffer.from(file.data ?? new Uint8Array());
    const method = file.method ?? 8;
    const body = method === 8 ? deflateRawSync(data) : data;
    const crc = crc32(data);
    let flags = 0;
    if (file.utf8 ?? typeof file.name === 'string') flags |= 0x800;
    if (file.encrypted) flags |= 0x1;
    if (file.dataDescriptor) flags |= 0x8;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(zip64 ? 45 : 20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(file.dataDescriptor ? 0 : crc, 14);
    local.writeUInt32LE(file.dataDescriptor ? 0 : zip64 ? 0xffffffff : body.length, 18);
    local.writeUInt32LE(file.dataDescriptor ? 0 : zip64 ? 0xffffffff : data.length, 22);
    local.writeUInt16LE(name.length, 26);
    const localExtra = zip64 && !file.dataDescriptor ? zip64Extra([data.length, body.length]) : Buffer.alloc(0);
    local.writeUInt16LE(localExtra.length, 28);
    const descriptor = file.dataDescriptor ? Buffer.alloc(16) : Buffer.alloc(0);
    if (file.dataDescriptor) {
      descriptor.writeUInt32LE(0x08074b50, 0);
      descriptor.writeUInt32LE(crc, 4);
      descriptor.writeUInt32LE(body.length, 8);
      descriptor.writeUInt32LE(data.length, 12);
    }
    locals.push(local, name, localExtra, body, descriptor);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(zip64 ? 45 : 20, 4);
    central.writeUInt16LE(zip64 ? 45 : 20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(zip64 ? 0xffffffff : body.length, 20);
    central.writeUInt32LE(zip64 ? 0xffffffff : data.length, 24);
    central.writeUInt16LE(name.length, 28);
    const centralExtra = zip64 ? zip64Extra([data.length, body.length, offset]) : Buffer.alloc(0);
    central.writeUInt16LE(centralExtra.length, 30);
    central.writeUInt32LE(name.at(-1) === 0x2f ? 0x10 : 0, 38);
    central.writeUInt32LE(zip64 ? 0xffffffff : offset, 42);
    centrals.push(central, name, centralExtra);

    offset += local.length + name.length + localExtra.length + body.length + descriptor.length;
  }

  const directory = Buffer.concat(centrals);
  const tail: Buffer[] = [];
  if (zip64) {
    const record = Buffer.alloc(56);
    record.writeUInt32LE(0x06064b50, 0);
    record.writeBigUInt64LE(44n, 4);
    record.writeUInt16LE(45, 12);
    record.writeUInt16LE(45, 14);
    record.writeBigUInt64LE(BigInt(files.length), 24);
    record.writeBigUInt64LE(BigInt(files.length), 32);
    record.writeBigUInt64LE(BigInt(directory.length), 40);
    record.writeBigUInt64LE(BigInt(offset), 48);
    const locator = Buffer.alloc(20);
    locator.writeUInt32LE(0x07064b50, 0);
    locator.writeBigUInt64LE(BigInt(offset + directory.length), 8);
    locator.writeUInt32LE(1, 16);
    tail.push(record, locator);
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(zip64 ? 0xffff : files.length, 8);
  end.writeUInt16LE(zip64 ? 0xffff : files.length, 10);
  end.writeUInt32LE(zip64 ? 0xffffffff : directory.length, 12);
  end.writeUInt32LE(zip64 ? 0xffffffff : offset, 16);
  return new Uint8Array(Buffer.concat([...locals, directory, ...tail, end]));
}

function zip64Extra(values: readonly number[]): Buffer {
  const extra = Buffer.alloc(4 + values.length * 8);
  extra.writeUInt16LE(0x0001, 0);
  extra.writeUInt16LE(values.length * 8, 2);
  values.forEach((value, i) => extra.writeBigUInt64LE(BigInt(value), 4 + i * 8));
  return extra;
}
