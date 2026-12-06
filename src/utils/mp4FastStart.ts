/**
 * Zero-dependency ISO BMFF (MP4/M4V/MOV) FastStart relocator.
 * Moves the `moov` metadata atom ahead of `mdat` media frames and updates
 * `stco`/`co64` chunk offsets so browsers can decode the very first video frame
 * after fetching only the initial ~200 KB instead of scanning the end of the file.
 *
 * Uses Blob.slice() for zero-copy assembly of the large `mdat` payload.
 * On any non-MP4, fragmented MP4 (`moof`), already-faststart file, or edge case,
 * returns the original Blob unchanged.
 */

interface TopBox {
  type: string;
  start: number;
  end: number;
  size: number;
  headerSize: number;
}

const CONTAINER_BOXES = new Set([
  'moov',
  'trak',
  'mdia',
  'minf',
  'stbl',
]);

const MAX_MOOV_IN_MEMORY_BYTES = 32 * 1024 * 1024;

function readFourCC(bytes: Uint8Array, offset: number): string {
  return String.fromCharCode(
    bytes[offset],
    bytes[offset + 1],
    bytes[offset + 2],
    bytes[offset + 3],
  );
}

async function readBlobBytes(blob: Blob, start: number, end: number): Promise<Uint8Array> {
  const buf = await blob.slice(start, end).arrayBuffer();
  return new Uint8Array(buf);
}

async function scanTopLevelBoxes(blob: Blob): Promise<TopBox[] | null> {
  const boxes: TopBox[] = [];
  let offset = 0;

  while (offset + 8 <= blob.size) {
    if (boxes.length > 4096) {
      return null;
    }

    const headerLen = Math.min(16, blob.size - offset);
    const header = await readBlobBytes(blob, offset, offset + headerLen);
    if (header.length < 8) return null;

    const view = new DataView(header.buffer, header.byteOffset, header.byteLength);
    const size32 = view.getUint32(0, false);
    const type = readFourCC(header, 4);

    let boxSize = size32;
    let headerSize = 8;

    if (size32 === 1) {
      if (header.length < 16) return null;
      const bigSize = view.getBigUint64(8, false);
      if (bigSize > BigInt(Number.MAX_SAFE_INTEGER)) return null;
      boxSize = Number(bigSize);
      headerSize = 16;
    } else if (size32 === 0) {
      boxSize = blob.size - offset;
    }

    if (boxSize < headerSize || offset + boxSize > blob.size) {
      return null;
    }

    boxes.push({
      type,
      start: offset,
      end: offset + boxSize,
      size: boxSize,
      headerSize,
    });
    offset += boxSize;
  }

  return offset === blob.size && boxes.length > 0 ? boxes : null;
}

function patchChunkOffsetsInPlace(
  moovBytes: Uint8Array,
  insertOffset: number,
  moovStart: number,
  moovSize: number,
): boolean {
  const view = new DataView(
    moovBytes.buffer,
    moovBytes.byteOffset,
    moovBytes.byteLength,
  );
  const shift = BigInt(moovSize);
  const rangeStart = BigInt(insertOffset);
  const rangeEnd = BigInt(moovStart);

  const walk = (start: number, end: number): boolean => {
    let cursor = start;
    while (cursor + 8 <= end) {
      const size32 = view.getUint32(cursor, false);
      const type = readFourCC(moovBytes, cursor + 4);
      let boxSize = size32;
      let headerSize = 8;

      if (size32 === 1) {
        if (cursor + 16 > end) return false;
        const bigSize = view.getBigUint64(cursor + 8, false);
        if (bigSize > BigInt(end - cursor)) return false;
        boxSize = Number(bigSize);
        headerSize = 16;
      } else if (size32 === 0) {
        boxSize = end - cursor;
      }

      if (boxSize < headerSize || cursor + boxSize > end) {
        return false;
      }

      const payloadStart = cursor + headerSize;
      const boxEnd = cursor + boxSize;

      if (CONTAINER_BOXES.has(type)) {
        if (!walk(payloadStart, boxEnd)) {
          return false;
        }
      } else if (type === 'stco') {
        if (payloadStart + 8 > boxEnd) return false;
        const entryCount = view.getUint32(payloadStart + 4, false);
        const tableStart = payloadStart + 8;
        if (tableStart + entryCount * 4 > boxEnd) return false;
        for (let i = 0; i < entryCount; i++) {
          const entryPos = tableStart + i * 4;
          const oldVal = BigInt(view.getUint32(entryPos, false));
          if (oldVal >= rangeStart && oldVal < rangeEnd) {
            const nextVal = oldVal + shift;
            if (nextVal > 0xffffffffn) {
              return false;
            }
            view.setUint32(entryPos, Number(nextVal), false);
          }
        }
      } else if (type === 'co64') {
        if (payloadStart + 8 > boxEnd) return false;
        const entryCount = view.getUint32(payloadStart + 4, false);
        const tableStart = payloadStart + 8;
        if (tableStart + entryCount * 8 > boxEnd) return false;
        for (let i = 0; i < entryCount; i++) {
          const entryPos = tableStart + i * 8;
          const oldVal = view.getBigUint64(entryPos, false);
          if (oldVal >= rangeStart && oldVal < rangeEnd) {
            view.setBigUint64(entryPos, oldVal + shift, false);
          }
        }
      }

      cursor = boxEnd;
    }
    return cursor === end;
  };

  return walk(0, moovBytes.length);
}

/**
 * Relocates the MP4 `moov` atom before the first `mdat` atom if needed.
 * Always resolves safely — falls back to the original Blob if relocation
 * isn't applicable or safe.
 */
export async function relocateMp4MoovToFront(
  blob: Blob,
  mimeType = '',
): Promise<Blob> {
  try {
    if (blob.size < 32) return blob;

    const lowerMime = mimeType.toLowerCase();
    if (
      lowerMime &&
      !lowerMime.includes('mp4') &&
      !lowerMime.includes('quicktime') &&
      !lowerMime.includes('m4v') &&
      !lowerMime.includes('octet-stream')
    ) {
      return blob;
    }

    const head = await readBlobBytes(blob, 0, Math.min(12, blob.size));
    if (head.length < 8 || readFourCC(head, 4) !== 'ftyp') {
      return blob;
    }

    const boxes = await scanTopLevelBoxes(blob);
    if (!boxes) return blob;

    // Do not modify fragmented MP4s (`moof` boxes)
    if (boxes.some((b) => b.type === 'moof')) {
      return blob;
    }

    const moov = boxes.find((b) => b.type === 'moov');
    const firstMdat = boxes.find((b) => b.type === 'mdat');
    if (!moov || !firstMdat) {
      return blob;
    }

    // Already FastStart!
    if (moov.start < firstMdat.start) {
      return blob;
    }

    if (moov.size > MAX_MOOV_IN_MEMORY_BYTES) {
      return blob;
    }

    const insertOffset = firstMdat.start;
    const rawMoov = await readBlobBytes(blob, moov.start, moov.end);
    const patchedOk = patchChunkOffsetsInPlace(
      rawMoov,
      insertOffset,
      moov.start,
      moov.size,
    );
    if (!patchedOk) {
      return blob;
    }

    const parts: BlobPart[] = [];
    if (insertOffset > 0) {
      parts.push(blob.slice(0, insertOffset));
    }
    parts.push(rawMoov.buffer.slice(rawMoov.byteOffset, rawMoov.byteOffset + rawMoov.byteLength) as ArrayBuffer);
    if (moov.start > insertOffset) {
      parts.push(blob.slice(insertOffset, moov.start));
    }
    if (moov.end < blob.size) {
      parts.push(blob.slice(moov.end, blob.size));
    }

    return new Blob(parts, {
      type: blob.type || mimeType || 'video/mp4',
    });
  } catch {
    return blob;
  }
}
