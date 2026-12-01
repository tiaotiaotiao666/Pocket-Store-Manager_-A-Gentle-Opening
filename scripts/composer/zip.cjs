#!/usr/bin/env node
'use strict';

/**
 * 跨平台安全 ZIP（C1）。
 *
 * 为什么不用既有打包逻辑：桌面端导出走的是 Windows 专用路径，云端 Worker 跑在 Linux/Node，
 * 不能复用；而且云端必须自己拒绝路径穿越、绝对路径、符号链接、重复路径与超大产物。
 *
 * 本模块只用 Node 标准库（zlib），不新增依赖：
 * - `writeZip(entries)`：确定性写入。条目按路径排序、时间戳固定、不写目录条目，
 *   同一份文件树在 Windows/Linux 上产出逐字节相同的 ZIP（zipSha256 才可复现）。
 * - `readZip(buffer)`：读取前先按安全规则校验中央目录，再解压并逐条校验 CRC32/长度。
 *
 * 安全规则（任一命中即抛 ArtifactZipError，错误码稳定、可断言）：
 * - `ZIP_PATH_ABSOLUTE` / `ZIP_PATH_TRAVERSAL` / `ZIP_PATH_INVALID` / `ZIP_PATH_DUPLICATE`
 * - `ZIP_SYMLINK_ENTRY`（unix 模式位 S_IFLNK）
 * - `ZIP_ENCRYPTED_ENTRY` / `ZIP_UNSUPPORTED_METHOD` / `ZIP_ZIP64_UNSUPPORTED`
 * - `ZIP_ENTRY_TOO_LARGE` / `ZIP_TOTAL_TOO_LARGE` / `ZIP_TOO_MANY_ENTRIES`
 * - `ZIP_CORRUPT` / `ZIP_CRC_MISMATCH` / `ZIP_SIZE_MISMATCH`
 */

const zlib = require('node:zlib');
const crypto = require('node:crypto');

/** 产物上限：单个条目 32 MiB、整包解压后 192 MiB、最多 20000 个文件。 */
const DEFAULT_LIMITS = Object.freeze({
  maxEntries: 20000,
  maxEntryBytes: 32 * 1024 * 1024,
  maxTotalBytes: 192 * 1024 * 1024,
  maxPathLength: 240,
});

class ArtifactZipError extends Error {
  constructor(code, message, details) {
    super(message);
    this.name = 'ArtifactZipError';
    this.code = code;
    this.details = details || null;
  }
}

function fail(code, message, details) {
  throw new ArtifactZipError(code, message, details);
}

function sha256Hex(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

// ---------------------------------------------------------------------------
// CRC32
// ---------------------------------------------------------------------------

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) {
      value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    table[index] = value;
  }
  return table;
})();

function crc32(buffer) {
  let crc = -1;
  for (let index = 0; index < buffer.length; index += 1) {
    crc = CRC_TABLE[(crc ^ buffer[index]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ -1) >>> 0;
}

// ---------------------------------------------------------------------------
// 路径规范化与安全判定（读写两侧共用同一套规则，避免「写入宽松、读取严格」的裂缝）
// ---------------------------------------------------------------------------

/**
 * 规范化 ZIP 内路径，返回 posix 相对路径。
 *
 * 拒绝：空路径、反斜杠、盘符、前导 `/`、任何 `..` 段、`.` 段、控制字符、超长路径。
 */
function normalizeEntryPath(rawPath, limits) {
  const lim = limits || DEFAULT_LIMITS;
  if (typeof rawPath !== 'string' || !rawPath.trim()) {
    fail('ZIP_PATH_INVALID', 'ZIP 条目路径为空', { path: String(rawPath) });
  }
  const value = rawPath;
  if (value.includes('\\')) fail('ZIP_PATH_INVALID', 'ZIP 条目路径不得使用反斜杠', { path: value });
  if (/^[A-Za-z]:/.test(value)) fail('ZIP_PATH_ABSOLUTE', 'ZIP 条目路径不得是 Windows 绝对路径', { path: value });
  if (value.startsWith('/')) fail('ZIP_PATH_ABSOLUTE', 'ZIP 条目路径不得是绝对路径', { path: value });
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(value)) fail('ZIP_PATH_INVALID', 'ZIP 条目路径含控制字符', { path: value });
  const segments = value.split('/');
  if (segments.some((segment) => segment === '..')) {
    fail('ZIP_PATH_TRAVERSAL', 'ZIP 条目路径含上级目录段', { path: value });
  }
  if (segments.some((segment) => segment === '.' )) {
    fail('ZIP_PATH_INVALID', 'ZIP 条目路径含当前目录段', { path: value });
  }
  // Windows aliases can redirect writes within or outside the intended file tree (ADS/device names).
  if (segments.some((segment) => /[<>:"|?*]/.test(segment) || /[. ]$/.test(segment)
      || /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *(?:\.|$)/i.test(segment))) {
    fail('ZIP_PATH_INVALID', 'ZIP 条目路径包含 Windows 保留名称或字符', { path: value });
  }
  if (segments.some((segment) => segment === '')) {
    fail('ZIP_PATH_INVALID', 'ZIP 条目路径含空段', { path: value });
  }
  if (value.length > lim.maxPathLength) {
    fail('ZIP_PATH_INVALID', 'ZIP 条目路径过长', { path: value, maxPathLength: lim.maxPathLength });
  }
  return value;
}

function sortEntries(entries) {
  return entries.slice().sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
}

/**
 * 读取前的中央目录校验：不信任 ZIP 自带字段，逐条按同一套规则判定。
 */
function assertSafeEntryList(list, limits) {
  const lim = limits || DEFAULT_LIMITS;
  if (list.length > lim.maxEntries) {
    fail('ZIP_TOO_MANY_ENTRIES', 'ZIP 条目数量超过上限', { count: list.length, maxEntries: lim.maxEntries });
  }
  const seen = new Set();
  let total = 0;
  for (const entry of list) {
    const normalized = normalizeEntryPath(entry.path, lim);
    const key = normalized.toLowerCase();
    if (seen.has(key)) {
      fail('ZIP_PATH_DUPLICATE', 'ZIP 含重复条目路径', { path: normalized });
    }
    seen.add(key);
    if (entry.uncompressedBytes > lim.maxEntryBytes) {
      fail('ZIP_ENTRY_TOO_LARGE', 'ZIP 单条目解压后超过上限', {
        path: normalized,
        bytes: entry.uncompressedBytes,
        maxEntryBytes: lim.maxEntryBytes,
      });
    }
    total += entry.uncompressedBytes;
    if (total > lim.maxTotalBytes) {
      fail('ZIP_TOTAL_TOO_LARGE', 'ZIP 解压总量超过上限', { bytes: total, maxTotalBytes: lim.maxTotalBytes });
    }
  }
  return { totalBytes: total, count: list.length };
}

// ---------------------------------------------------------------------------
// 写入
// ---------------------------------------------------------------------------

/** 固定 1980-01-01 00:00:00，保证同一文件树跨平台逐字节复现。 */
const FIXED_DOS_TIME = 0;
const FIXED_DOS_DATE = ((1980 - 1980) << 9) | (1 << 5) | 1;

const FLAG_UTF8 = 0x0800;
const METHOD_STORE = 0;
const METHOD_DEFLATE = 8;

function toBuffer(data) {
  if (Buffer.isBuffer(data)) return data;
  if (typeof data === 'string') return Buffer.from(data, 'utf8');
  if (data instanceof Uint8Array) return Buffer.from(data);
  fail('ZIP_PATH_INVALID', 'ZIP 条目内容必须是 Buffer / Uint8Array / string');
  return null;
}

/**
 * 写 ZIP。
 *
 * @param {Array<{path: string, data: Buffer|string}>|Map<string, Buffer|string>} input
 * @param {{limits?: object}} [options]
 * @returns {{buffer: Buffer, entries: Array<{path: string, bytes: number, method: number, sha256: string}>, zipSha256: string, bytes: number}}
 */
function writeZip(input, options) {
  const opts = options || {};
  const limits = opts.limits || DEFAULT_LIMITS;
  const raw = input instanceof Map
    ? Array.from(input.entries()).map(([entryPath, data]) => ({ path: entryPath, data }))
    : Array.isArray(input) ? input : null;
  if (!raw) fail('ZIP_PATH_INVALID', 'writeZip 需要条目数组或 Map');

  const prepared = raw.map((entry) => {
    const entryPath = normalizeEntryPath(entry.path, limits);
    const data = toBuffer(entry.data);
    if (data.length > limits.maxEntryBytes) {
      fail('ZIP_ENTRY_TOO_LARGE', 'ZIP 单条目超过上限', { path: entryPath, bytes: data.length });
    }
    return { path: entryPath, data };
  });
  const sorted = sortEntries(prepared);
  assertSafeEntryList(sorted.map((entry) => ({ path: entry.path, uncompressedBytes: entry.data.length })), limits);

  const chunks = [];
  const central = [];
  let offset = 0;
  const summary = [];

  for (const entry of sorted) {
    const nameBuffer = Buffer.from(entry.path, 'utf8');
    const deflated = zlib.deflateRawSync(entry.data, { level: 9 });
    const useDeflate = deflated.length < entry.data.length;
    const payload = useDeflate ? deflated : entry.data;
    const method = useDeflate ? METHOD_DEFLATE : METHOD_STORE;
    const crc = crc32(entry.data);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(FLAG_UTF8, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(FIXED_DOS_TIME, 10);
    local.writeUInt16LE(FIXED_DOS_DATE, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(entry.data.length, 22);
    local.writeUInt16LE(nameBuffer.length, 26);
    local.writeUInt16LE(0, 28);

    chunks.push(local, nameBuffer, payload);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(0x031e, 4); // made by unix, version 3.0
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(FLAG_UTF8, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(FIXED_DOS_TIME, 12);
    centralHeader.writeUInt16LE(FIXED_DOS_DATE, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(payload.length, 20);
    centralHeader.writeUInt32LE(entry.data.length, 24);
    centralHeader.writeUInt16LE(nameBuffer.length, 28);
    centralHeader.writeUInt16LE(0, 30); // extra
    centralHeader.writeUInt16LE(0, 32); // comment
    centralHeader.writeUInt16LE(0, 34); // disk
    centralHeader.writeUInt16LE(0, 36); // internal attrs
    // 普通文件，权限 0644；显式避免写入符号链接模式位。
    centralHeader.writeUInt32LE((0o100644 << 16) >>> 0, 38);
    centralHeader.writeUInt32LE(offset, 42);
    central.push(centralHeader, nameBuffer);

    summary.push({
      path: entry.path,
      bytes: entry.data.length,
      method,
      sha256: 'sha256:' + sha256Hex(entry.data),
    });
    offset += local.length + nameBuffer.length + payload.length;
  }

  const centralBuffer = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(sorted.length, 8);
  end.writeUInt16LE(sorted.length, 10);
  end.writeUInt32LE(centralBuffer.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);

  const buffer = Buffer.concat([...chunks, centralBuffer, end]);
  return {
    buffer,
    entries: summary,
    zipSha256: sha256Hex(buffer),
    bytes: buffer.length,
  };
}

// ---------------------------------------------------------------------------
// 读取
// ---------------------------------------------------------------------------

function findEndOfCentralDirectory(buffer) {
  const minimum = Math.max(0, buffer.length - 65557);
  for (let offset = buffer.length - 22; offset >= minimum; offset -= 1) {
    if (buffer.readUInt32LE(offset) === 0x06054b50) return offset;
  }
  fail('ZIP_CORRUPT', 'ZIP 缺少中央目录结束记录');
  return -1;
}

/**
 * 读 ZIP，并在解压前完成全部安全检查。
 *
 * @param {Buffer} buffer
 * @param {{limits?: object}} [options]
 * @returns {{entries: Map<string, Buffer>, order: string[], totalBytes: number, zipSha256: string}}
 */
function readZip(buffer, options) {
  const opts = options || {};
  const limits = opts.limits || DEFAULT_LIMITS;
  if (!Buffer.isBuffer(buffer) || buffer.length < 22) {
    fail('ZIP_CORRUPT', 'ZIP 内容为空或长度不足');
  }
  const eocdOffset = findEndOfCentralDirectory(buffer);
  const entryCount = buffer.readUInt16LE(eocdOffset + 10);
  const centralSize = buffer.readUInt32LE(eocdOffset + 12);
  const centralOffset = buffer.readUInt32LE(eocdOffset + 16);
  if (entryCount === 0xffff || centralOffset === 0xffffffff) {
    fail('ZIP_ZIP64_UNSUPPORTED', 'ZIP64 不受支持');
  }
  if (entryCount > limits.maxEntries) {
    fail('ZIP_TOO_MANY_ENTRIES', 'ZIP 条目数量超过上限', { count: entryCount, maxEntries: limits.maxEntries });
  }
  if (centralOffset + centralSize > buffer.length) {
    fail('ZIP_CORRUPT', 'ZIP 中央目录越界');
  }

  const descriptors = [];
  let cursor = centralOffset;
  for (let index = 0; index < entryCount; index += 1) {
    if (cursor + 46 > buffer.length || buffer.readUInt32LE(cursor) !== 0x02014b50) {
      fail('ZIP_CORRUPT', 'ZIP 中央目录条目损坏', { index });
    }
    const flags = buffer.readUInt16LE(cursor + 8);
    const method = buffer.readUInt16LE(cursor + 10);
    const crc = buffer.readUInt32LE(cursor + 16);
    const compressedBytes = buffer.readUInt32LE(cursor + 20);
    const uncompressedBytes = buffer.readUInt32LE(cursor + 24);
    const nameLength = buffer.readUInt16LE(cursor + 28);
    const extraLength = buffer.readUInt16LE(cursor + 30);
    const commentLength = buffer.readUInt16LE(cursor + 32);
    const externalAttrs = buffer.readUInt32LE(cursor + 38);
    const localOffset = buffer.readUInt32LE(cursor + 42);
    const nameStart = cursor + 46;
    const nameEnd = nameStart + nameLength;
    if (nameEnd > buffer.length) fail('ZIP_CORRUPT', 'ZIP 条目标志名越界', { index });
    const rawName = buffer.subarray(nameStart, nameEnd).toString('utf8');

    if (flags & 0x0001) fail('ZIP_ENCRYPTED_ENTRY', 'ZIP 含加密条目', { path: rawName });
    if (method !== METHOD_STORE && method !== METHOD_DEFLATE) {
      fail('ZIP_UNSUPPORTED_METHOD', 'ZIP 条目压缩算法不受支持', { path: rawName, method });
    }
    const unixMode = (externalAttrs >>> 16) & 0xffff;
    if ((unixMode & 0xf000) === 0xa000) {
      fail('ZIP_SYMLINK_ENTRY', 'ZIP 含符号链接条目', { path: rawName });
    }

    descriptors.push({
      path: rawName,
      flags,
      method,
      crc,
      compressedBytes,
      uncompressedBytes,
      localOffset,
    });
    cursor = nameEnd + extraLength + commentLength;
  }

  const safety = assertSafeEntryList(descriptors, limits);

  const entries = new Map();
  for (const descriptor of descriptors) {
    const normalized = normalizeEntryPath(descriptor.path, limits);
    const localOffset = descriptor.localOffset;
    if (localOffset + 30 > buffer.length || buffer.readUInt32LE(localOffset) !== 0x04034b50) {
      fail('ZIP_CORRUPT', 'ZIP 本地文件头损坏', { path: normalized });
    }
    const localNameLength = buffer.readUInt16LE(localOffset + 26);
    const localExtraLength = buffer.readUInt16LE(localOffset + 28);
    const localNameStart = localOffset + 30;
    const localNameEnd = localNameStart + localNameLength;
    if (localNameEnd > centralOffset || buffer.subarray(localNameStart, localNameEnd).toString('utf8') !== descriptor.path
        || buffer.readUInt16LE(localOffset + 6) !== descriptor.flags
        || buffer.readUInt16LE(localOffset + 8) !== descriptor.method) {
      fail('ZIP_CORRUPT', 'ZIP 本地文件头与中央目录不一致', { path: normalized });
    }
    const dataStart = localNameEnd + localExtraLength;
    const dataEnd = dataStart + descriptor.compressedBytes;
    if (dataEnd > centralOffset) fail('ZIP_CORRUPT', 'ZIP 条目数据越界', { path: normalized });
    const compressed = buffer.subarray(dataStart, dataEnd);

    let data;
    if (descriptor.method === METHOD_STORE) {
      data = Buffer.from(compressed);
    } else {
      try {
        data = zlib.inflateRawSync(compressed, { maxOutputLength: Math.max(descriptor.uncompressedBytes, 1) });
      } catch (error) {
        fail('ZIP_CORRUPT', 'ZIP 条目解压失败', { path: normalized, reason: String(error && error.message) });
      }
    }
    if (data.length !== descriptor.uncompressedBytes) {
      fail('ZIP_SIZE_MISMATCH', 'ZIP 条目长度与中央目录不一致', {
        path: normalized,
        expected: descriptor.uncompressedBytes,
        actual: data.length,
      });
    }
    if (crc32(data) !== descriptor.crc) {
      fail('ZIP_CRC_MISMATCH', 'ZIP 条目 CRC32 校验失败', { path: normalized });
    }
    entries.set(normalized, data);
  }

  return {
    entries,
    order: descriptors.map((descriptor) => normalizeEntryPath(descriptor.path, limits)),
    totalBytes: safety.totalBytes,
    zipSha256: sha256Hex(buffer),
  };
}

module.exports = {
  ArtifactZipError,
  DEFAULT_LIMITS,
  METHOD_DEFLATE,
  METHOD_STORE,
  assertSafeEntryList,
  crc32,
  normalizeEntryPath,
  readZip,
  sha256Hex,
  writeZip,
};
