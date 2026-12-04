const crcTable = Uint32Array.from({ length: 256 }, (_, index) => {
  let crc = index;
  for (let bit = 0; bit < 8; bit++) {
    crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return crc >>> 0;
});

function appendCrc32(chunk: Uint8Array, initial: number) {
  let crc = initial ^ 0xffffffff;
  for (const byte of chunk) crc = (crc >>> 8) ^ crcTable[(crc ^ byte) & 0xff];
  return (crc ^ 0xffffffff) >>> 0;
}

type Entry = {
  filename: string;
  open: () => Promise<ReadableStream<Uint8Array>>;
};

const HEADER_FLAGS = 0x0808; // UTF-8 names and streamed data descriptors
const ZIP32_LIMIT = 0xffffffff;
const ZIP_VERSION = 20;

async function* archive(entries: ReadonlyArray<Entry>) {
  const directory: Buffer[] = [];
  const names = new Set<string>();
  let offset = 0;
  for (const entry of entries) {
    if (
      !/^[a-z0-9._-]{1,180}\.pdf$/i.test(entry.filename) ||
      names.has(entry.filename.toLowerCase())
    ) {
      throw new Error("Invalid or duplicate archive filename");
    }
    names.add(entry.filename.toLowerCase());
    const filename = Buffer.from(entry.filename, "utf8");
    const stream = await entry.open();
    const reader = stream.getReader();
    const start = offset;
    let size = 0;
    let crc = 0;
    let done = false;
    try {
      const header = Buffer.alloc(30);
      header.writeUInt32LE(0x04034b50, 0);
      header.writeUInt16LE(ZIP_VERSION, 4);
      header.writeUInt16LE(HEADER_FLAGS, 6);
      header.writeUInt16LE(0x21, 12); // 1980-01-01, DOS date
      header.writeUInt16LE(filename.length, 26);
      offset += header.length + filename.length;
      yield Buffer.concat([header, filename]);

      while (true) {
        const next = await reader.read();
        if (next.done) {
          done = true;
          break;
        }
        size += next.value.byteLength;
        offset += next.value.byteLength;
        if (offset >= ZIP32_LIMIT)
          throw new Error("Archive exceeds ZIP32 size");
        crc = appendCrc32(next.value, crc);
        yield next.value;
      }

      const descriptor = Buffer.alloc(16);
      descriptor.writeUInt32LE(0x08074b50, 0);
      descriptor.writeUInt32LE(crc, 4);
      descriptor.writeUInt32LE(size, 8);
      descriptor.writeUInt32LE(size, 12);
      offset += descriptor.length;
      yield descriptor;
    } finally {
      if (!done) await reader.cancel().catch(() => undefined);
      reader.releaseLock();
    }

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(ZIP_VERSION, 4);
    central.writeUInt16LE(ZIP_VERSION, 6);
    central.writeUInt16LE(HEADER_FLAGS, 8);
    central.writeUInt16LE(0x21, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(size, 20);
    central.writeUInt32LE(size, 24);
    central.writeUInt16LE(filename.length, 28);
    central.writeUInt32LE(start, 42);
    directory.push(Buffer.concat([central, filename]));
  }

  const entriesSize = directory.reduce(
    (total, entry) => total + entry.length,
    0,
  );
  if (offset + entriesSize + 22 >= ZIP32_LIMIT)
    throw new Error("Archive exceeds ZIP32 size");
  yield* directory;
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(entriesSize, 12);
  end.writeUInt32LE(offset, 16);
  yield end;
}

// STORE keeps each issued PDF byte-for-byte. Only ZIP metadata and the current
// input chunk are kept in memory, even for an order with many tickets.
export function ticketArchive(entries: ReadonlyArray<Entry>) {
  if (entries.length < 1 || entries.length > 100)
    throw new Error("Invalid number of ticket files");
  const iterator = archive(entries);
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const result = await iterator.next();
        if (result.done) controller.close();
        else controller.enqueue(result.value);
      } catch (error) {
        controller.error(error);
      }
    },
    async cancel() {
      await iterator.return(undefined);
    },
  });
}
