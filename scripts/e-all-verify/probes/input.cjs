'use strict';

/**
 * N 组：输入面（参考图 / 视觉能力 / 图片限度）。
 *
 * 只 require `desktop/agent-runtime`（index.cjs）的公开面：
 * `createAssetImageResolver` / `resolveAssetImages` / `buildMultimodalContent` /
 * `resolveVisionSupport` / `classifyImageEvidence` / `MAX_IMAGE_*`。
 *
 * 事实口径（rev15 §14.8 / E1 验收第 1 条）：
 *  - 图片只走既有 assetId 通道；路径 / base64 / data URL 一律 AGENT_IMAGE_INVALID / AGENT_PAYLOAD_INVALID；
 *  - 视觉能力 fail-closed：未显式声明 supportsVision === true 就不许把图发出去，也不许静默降级成纯文本；
 *  - 「文本里出现 assetId」不等于「模型看过图」，本轮 multimodal 必须为 false。
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const fixture = require('../lib/fixture.cjs');
const { assert, assertEqual } = require('../lib/harness.cjs');

const GROUP = 'input';
const RUNTIME = require(path.join(fixture.REPO, 'desktop', 'agent-runtime', 'index.cjs'));
const PROJECT_ID = 'p_probeinput01';

/** 现场生成一张结构完全合法（含正确 chunk CRC）的 1x1 RGBA PNG。 */
function tinyPng() {
  const zlib = require('node:zlib');
  const chunk = (type, data) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length, 0);
    const typeBuf = Buffer.from(type, 'ascii');
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(zlib.crc32(Buffer.concat([typeBuf, data])) >>> 0, 0);
    return Buffer.concat([length, typeBuf, data, crc]);
  };
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(1, 0);
  ihdr.writeUInt32BE(1, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const raw = Buffer.from([0x00, 0xff, 0x00, 0x00, 0x00]); // filter0 + 1 px RGBA
  return Buffer.concat([signature, chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0))]);
}

const TINY_PNG = tinyPng();

/**
 * 造一个只用于图片解析的私有 userData：
 * `<root>/projects/<projectId>/{project.json, assets/images/<file>}`。
 */
function assetRoot(prefix) {
  const userDataDir = fixture.tempRoot(prefix);
  const projectDir = path.join(userDataDir, 'projects', PROJECT_ID);
  const imagesDir = path.join(projectDir, 'assets', 'images');
  fs.mkdirSync(imagesDir, { recursive: true });
  const doc = { schemaVersion: 'project.v1', projectId: PROJECT_ID, assets: { images: [] } };
  const write = () => fs.writeFileSync(path.join(projectDir, 'project.json'), JSON.stringify(doc, null, 2), 'utf8');
  write();
  const addImage = (options) => {
    const opts = options || {};
    const assetId = opts.assetId || 'a_' + crypto.randomBytes(8).toString('hex');
    const fileName = opts.fileName || assetId.slice(2) + '.png';
    const buffer = opts.buffer || TINY_PNG;
    if (opts.writeFile !== false) fs.writeFileSync(path.join(imagesDir, fileName), buffer);
    doc.assets.images.push({
      assetId,
      fileName,
      mime: opts.mime || 'image/png',
      bytes: opts.bytes === undefined ? buffer.length : opts.bytes,
      ...(opts.sha256 ? { sha256: opts.sha256 } : {}),
    });
    write();
    return { assetId, fileName, buffer };
  };
  return { userDataDir, projectDir, imagesDir, doc, addImage, dispose: () => fixture.removeTree(userDataDir) };
}

function codeOf(error) {
  return error && typeof error.code === 'string' ? error.code : null;
}

function reasonOf(error) {
  return error && typeof error.reason === 'string' ? error.reason : null;
}

const CASES = [
  {
    id: 'N01',
    group: GROUP,
    title: '缺图 / 缺项目：assetId 不在项目资产里、或项目目录缺失时拒绝（AGENT_IMAGE_INVALID）',
    expected: '不存在的 assetId → AGENT_IMAGE_INVALID(asset_not_found)；项目缺失 → AGENT_IMAGE_INVALID(project_missing)；两者都零图片字节读出',
    run: async ({ log, onCleanup }) => {
      const root = assetRoot('n01');
      onCleanup(root.dispose);
      const resolver = RUNTIME.createAssetImageResolver({ userDataDir: root.userDataDir, projectId: PROJECT_ID });

      assertEqual(resolver.describe().maxImagesPerTurn, RUNTIME.MAX_IMAGES_PER_TURN, 'describe 必须如实报告每轮图片上限');
      assertEqual(resolver.describe().maxBytes, RUNTIME.MAX_IMAGE_BYTES, 'describe 必须如实报告单图字节上限');

      const missing = (() => {
        try {
          resolver.resolve({ assetId: 'a_ffffffffffffffff' });
          return null;
        } catch (error) {
          return error;
        }
      })();
      log.step('未知 assetId', { code: codeOf(missing), reason: reasonOf(missing) });
      assert(missing, '未知 assetId 必须抛错（不得返回空图）');
      assertEqual(codeOf(missing), 'AGENT_IMAGE_INVALID', '缺图必须归入 AGENT_IMAGE_INVALID');
      assertEqual(reasonOf(missing), 'asset_not_found', '缺图原因必须是 asset_not_found');

      const missingProject = (() => {
        try {
          RUNTIME.resolveAssetImage({ userDataDir: root.userDataDir, projectId: 'proj-nope', assetId: 'a_ffffffffffffffff' });
          return null;
        } catch (error) {
          return error;
        }
      })();
      log.step('不存在的项目', { code: codeOf(missingProject), reason: reasonOf(missingProject) });
      assert(missingProject, '项目缺失必须抛错');
      assertEqual(codeOf(missingProject), 'AGENT_IMAGE_INVALID', '项目缺失必须归入 AGENT_IMAGE_INVALID');
      fixture.assertNoLeak({ message: missing.message }, [root.userDataDir], '缺图失败体不得回显私有根');

      // 正常通道仍然可用（拒绝不是"全坏"）。
      const ok = root.addImage({});
      const resolved = resolver.resolve({ assetId: ok.assetId });
      assertEqual(resolved.mime, 'image/png', '合法图片必须解析出真实 MIME');
      assertEqual(resolved.dataUrl.startsWith('data:image/png;base64,'), true, '解析结果内部带 dataUrl 供请求使用');
      return {
        detail: '缺图 → AGENT_IMAGE_INVALID/asset_not_found；缺项目 → AGENT_IMAGE_INVALID/project_missing；合法图可解析',
        observed: { missingReason: reasonOf(missing), missingProjectReason: reasonOf(missingProject), mime: resolved.mime },
      };
    },
  },
  {
    id: 'N02',
    group: GROUP,
    title: '坏图：非图片字节 / 声明的 MIME 不符 / 摘要与登记不一致 一律 AGENT_IMAGE_INVALID（不读进模型）',
    expected: 'garbage 字节 → unsupported_type；mime 声明 jpeg 实为 png → mime_mismatch；sha256 不符 → asset_digest_mismatch',
    run: async ({ log, onCleanup }) => {
      const root = assetRoot('n02');
      onCleanup(root.dispose);
      const resolver = RUNTIME.createAssetImageResolver({ userDataDir: root.userDataDir, projectId: PROJECT_ID });
      const attempt = (request) => {
        try {
          resolver.resolve(request);
          return null;
        } catch (error) {
          return error;
        }
      };

      const garbage = root.addImage({ buffer: Buffer.from('这不是图片，只是一段文本载荷。'.repeat(4), 'utf8') });
      const e1 = attempt({ assetId: garbage.assetId });
      log.step('非图片字节', { code: codeOf(e1), reason: reasonOf(e1) });
      assertEqual(codeOf(e1), 'AGENT_IMAGE_INVALID', '非图片字节必须 AGENT_IMAGE_INVALID');
      assertEqual(reasonOf(e1), 'unsupported_type', '非图片字节原因必须是 unsupported_type');

      const wrongMime = root.addImage({ mime: 'image/jpeg' });
      const e2 = attempt({ assetId: wrongMime.assetId });
      log.step('MIME 声明不符', { code: codeOf(e2), reason: reasonOf(e2) });
      assertEqual(reasonOf(e2), 'mime_mismatch', '真实类型与声明不一致必须 mime_mismatch（只信魔数）');

      const tampered = root.addImage({ sha256: 'sha256:' + '0'.repeat(64) });
      const e3 = attempt({ assetId: tampered.assetId });
      log.step('摘要不符', { code: codeOf(e3), reason: reasonOf(e3) });
      assertEqual(reasonOf(e3), 'asset_digest_mismatch', '文件被改动必须 asset_digest_mismatch');

      // 结构校验本身也必须先拒后放：截断的 PNG 头不得被当成图片。
      const truncated = (() => {
        try {
          RUNTIME.validateImageStructure(TINY_PNG.subarray(0, 20), 'image/png');
          return null;
        } catch (error) {
          return error;
        }
      })();
      log.step('截断的 PNG', { code: codeOf(truncated), reason: reasonOf(truncated) });
      assert(truncated, '截断的 PNG 必须被结构校验拒绝');
      assertEqual(codeOf(truncated), 'AGENT_IMAGE_INVALID', '结构校验失败必须 AGENT_IMAGE_INVALID');
      return {
        detail: '三类坏图全部 AGENT_IMAGE_INVALID（unsupported_type/mime_mismatch/asset_digest_mismatch），截断 PNG 也被拒',
        observed: {
          unsupported: reasonOf(e1), mimeMismatch: reasonOf(e2), digestMismatch: reasonOf(e3), truncated: reasonOf(truncated),
        },
      };
    },
  },
  {
    id: 'N03',
    group: GROUP,
    title: '超限：多图（>1）/ 单图超 2 MiB / 调用方把 maxBytes 调大 一律拒绝（上限不可放宽）',
    expected: '两张图 → AGENT_IMAGE_INVALID(too_many_images)；>2MiB → image_too_large；limits.maxBytes 只能收紧不能放宽',
    run: async ({ log, onCleanup }) => {
      const root = assetRoot('n03');
      onCleanup(root.dispose);
      const resolver = RUNTIME.createAssetImageResolver({ userDataDir: root.userDataDir, projectId: PROJECT_ID });
      const first = root.addImage({});
      const second = root.addImage({});

      const tooMany = (() => {
        try {
          resolver.resolveMany({ assetIds: [first.assetId, second.assetId] });
          return null;
        } catch (error) {
          return error;
        }
      })();
      log.step('两张图', { code: codeOf(tooMany), reason: reasonOf(tooMany) });
      assertEqual(codeOf(tooMany), 'AGENT_IMAGE_INVALID', '多图必须 AGENT_IMAGE_INVALID');
      assertEqual(reasonOf(tooMany), 'too_many_images', '多图原因必须是 too_many_images');

      // 单图 3 MiB（魔数合法即可，超限在结构校验之前判定）。
      const big = Buffer.concat([TINY_PNG, Buffer.alloc(3 * 1024 * 1024, 0x20)]);
      const bigAsset = root.addImage({ buffer: big, mime: 'image/png' });
      const tooLarge = (() => {
        try {
          resolver.resolve({ assetId: bigAsset.assetId });
          return null;
        } catch (error) {
          return error;
        }
      })();
      log.step('3 MiB 单图', { code: codeOf(tooLarge), reason: reasonOf(tooLarge) });
      assertEqual(reasonOf(tooLarge), 'image_too_large', '超过 2 MiB 必须 image_too_large');

      const widened = (() => {
        try {
          resolver.resolve({ assetId: bigAsset.assetId, limits: { maxBytes: 8 * 1024 * 1024 } });
          return null;
        } catch (error) {
          return error;
        }
      })();
      log.step('调用方请求放宽到 8 MiB', { reason: reasonOf(widened) });
      assertEqual(reasonOf(widened), 'image_too_large', 'maxBytes 只能收紧不能放宽（8 MiB 请求依然被 2 MiB 上限拦住）');

      const tightened = (() => {
        try {
          resolver.resolve({
            assetId: root.addImage({ buffer: Buffer.concat([TINY_PNG, Buffer.alloc(4096, 0)]) }).assetId,
            limits: { maxBytes: 1024 },
          });
          return null;
        } catch (error) {
          return error;
        }
      })();
      log.step('调用方收紧到 1 KiB', { reason: reasonOf(tightened) });
      assertEqual(reasonOf(tightened), 'image_too_large', '收紧后的上限必须生效');
      return {
        detail: '多图/超字节/放宽请求全部被拒；上限 2 MiB 与每轮 1 张都不可由调用方放宽',
        observed: {
          tooMany: reasonOf(tooMany), tooLarge: reasonOf(tooLarge), widened: reasonOf(widened), tightened: reasonOf(tightened),
        },
      };
    },
  },
  {
    id: 'N04',
    group: GROUP,
    title: '无视觉能力模型：fail-closed 拒绝（AGENT_VISION_UNAVAILABLE），不得静默降级成纯文本',
    expected: 'vision:false → vision_disabled；未声明能力且模型不支持 → vision_unsupported；只有显式 true / supportsVision===true 才放行',
    run: async ({ log }) => {
      const disabled = RUNTIME.resolveVisionSupport({ vision: false });
      log.step('vision:false', disabled);
      assertEqual(disabled.ok, false, '显式关闭视觉必须拒绝');
      assertEqual(codeOf(disabled.error), 'AGENT_VISION_UNAVAILABLE', '视觉不可用必须是 AGENT_VISION_UNAVAILABLE');
      assertEqual(reasonOf(disabled.error), 'vision_disabled', '原因必须是 vision_disabled');

      const undeclared = RUNTIME.resolveVisionSupport({});
      log.step('未声明', undeclared);
      assertEqual(undeclared.ok, false, '未声明视觉能力必须按不支持处理（fail-closed）');
      assertEqual(reasonOf(undeclared.error), 'vision_unsupported', '原因必须是 vision_unsupported');

      const modelSaysNo = RUNTIME.resolveVisionSupport({ vision: 'auto', modelDescribe: { supportsVision: false } });
      log.step('auto + 模型不支持', modelSaysNo);
      assertEqual(modelSaysNo.ok, false, 'auto 且模型不支持时不得放行');

      const modelSaysYes = RUNTIME.resolveVisionSupport({ vision: 'auto', modelDescribe: { supportsVision: true } });
      log.step('auto + 模型支持', modelSaysYes);
      assertEqual(modelSaysYes.ok, true, '模型明确 supportsVision:true 才放行');

      const explicit = RUNTIME.resolveVisionSupport({ vision: true });
      assertEqual(explicit.ok, true, '显式 vision:true 放行');
      fixture.assertNoLeak({ message: undeclared.error.message }, [], '视觉不可用文案不得含路径/密钥');
      assertEqual(/降级/.test(String(undeclared.error.message)), true,
        '拒绝文案应明确"已拒绝按纯文本降级处理"，避免 UI 误以为还能发图');
      return {
        detail: '四类能力声明全部按 fail-closed 判定：只有显式/模型声明支持才放行',
        observed: {
          disabled: reasonOf(disabled.error),
          undeclared: reasonOf(undeclared.error),
          autoNo: modelSaysNo.ok,
          autoYes: modelSaysYes.ok,
        },
      };
    },
  },
  {
    id: 'N05',
    group: GROUP,
    title: '图片只走 assetId 通道：data URL / 绝对路径 / 非 assetId 形状一律 AGENT_PAYLOAD_INVALID（startRun 零落盘）',
    expected: 'imageAssetIds 里出现 data URL、盘符路径、超 4 项、非字符串 → AGENT_PAYLOAD_INVALID，且不创建 run 目录',
    run: async ({ log, onCleanup }) => {
      const ws = fixture.createWorkspace({ prefix: 'n05' });
      onCleanup(ws.dispose);
      const coordinator = require(path.join(fixture.REPO, 'desktop', 'agent-workspace', 'run-coordinator.cjs'))
        .createRunCoordinator({ userDataDir: ws.userDataDir });
      const attemptStart = (imageAssetIds) => coordinator.startRun({
        ...fixture.DEFAULT_RUN_INPUT,
        projectId: ws.projectId,
        imageAssetIds,
      });
      const runsDir = path.join(ws.userDataDir, 'projects', ws.projectId, 'agent-workspace', 'runs');
      const before = fs.existsSync(runsDir) ? fs.readdirSync(runsDir).length : 0;

      const samples = {
        dataUrl: ['data:image/png;base64,iVBORw0KGgo='],
        absolutePath: ['C:\\tmp\\shot.png'],
        parentTraversal: ['../../assets/images/x.png'],
        tooMany: ['a_0000000000000001', 'a_0000000000000002', 'a_0000000000000003', 'a_0000000000000004', 'a_0000000000000005'],
        notString: [{ assetId: 'a_0000000000000001' }],
        oversizedId: ['a_' + '0'.repeat(80)],
      };
      const results = {};
      for (const [name, imageAssetIds] of Object.entries(samples)) {
        const result = attemptStart(imageAssetIds);
        results[name] = { ok: result.ok, code: result.code };
        log.step(name, results[name]);
        assertEqual(result.ok, false, name + ' 必须被拒绝');
        assertEqual(result.code, 'AGENT_PAYLOAD_INVALID', name + ' 必须是 AGENT_PAYLOAD_INVALID');
      }
      const after = fs.existsSync(runsDir) ? fs.readdirSync(runsDir).length : 0;
      assertEqual(after, before, '被拒的 startRun 不得创建 run 目录');
      // 合法形状的 assetId 才会被接受（通道本身可用）。
      const okRun = attemptStart(['a_0123456789abcdef']);
      assertEqual(okRun.ok, true, '合法 assetId 形状必须被接受（否则通道等于全关）');
      return {
        detail: 'data URL / 绝对路径 / 相对穿越 / 超 4 项 / 非字符串 / 超长 id 全部 AGENT_PAYLOAD_INVALID 且零落盘',
        observed: results,
      };
    },
  },
  {
    id: 'N06',
    group: GROUP,
    title: '图像证据判定不造假：文本里只有 assetId → multimodal=false；真图才 image_parts',
    expected: 'classifyImageEvidence 三态判定；buildMultimodalContent 多图/空文本仍拒绝',
    run: async ({ log }) => {
      const textOnly = RUNTIME.classifyImageEvidence({ utterance: '参考图 a_0123456789abcdef 照这个做', images: [] });
      log.step('文本里只有 assetId', textOnly);
      assertEqual(textOnly.multimodal, false, '文本里出现 assetId 不得算作"模型看过图"');
      assertEqual(textOnly.kind, 'asset_id_text_only', '必须单列 asset_id_text_only');
      assertEqual(textOnly.imageCount, 0, '文本证据的 imageCount 必须是 0');

      const none = RUNTIME.classifyImageEvidence({ utterance: '把商品卡改成两列' });
      assertEqual(none.kind, 'none', '没有图也没有 assetId 必须是 none');

      const withImage = RUNTIME.classifyImageEvidence({
        utterance: '照做', images: [{ mime: 'image/png', dataUrl: 'data:image/png;base64,AA' }],
      });
      log.step('真图', withImage);
      assertEqual(withImage.multimodal, true, '有解析后的图片对象才 multimodal=true');
      assertEqual(withImage.kind, 'image_parts', '真图必须是 image_parts');

      const parts = RUNTIME.buildMultimodalContent({
        utterance: '照做',
        images: [{ mime: 'image/png', dataUrl: 'data:image/png;base64,AA' }],
      });
      assertEqual(parts.length, 2, 'content parts = 1 段文本 + 1 张图');
      assertEqual(parts[1].type, 'image_url', '图片必须是 image_url part');

      const tooMany = (() => {
        try {
          RUNTIME.buildMultimodalContent({
            utterance: '照做',
            images: [
              { mime: 'image/png', dataUrl: 'data:image/png;base64,AA' },
              { mime: 'image/png', dataUrl: 'data:image/png;base64,AA' },
            ],
          });
          return null;
        } catch (error) {
          return error;
        }
      })();
      log.step('两图 parts', { code: codeOf(tooMany), reason: reasonOf(tooMany) });
      assertEqual(reasonOf(tooMany), 'too_many_images', '构造 content 时多图也必须拒绝');

      const emptyText = (() => {
        try {
          RUNTIME.buildMultimodalContent({ utterance: '   ', images: [] });
          return null;
        } catch (error) {
          return error;
        }
      })();
      assertEqual(reasonOf(emptyText), 'utterance_missing', '空指令且无图必须拒绝（不得发空消息）');
      return {
        detail: '三态判定正确（只有真图 multimodal=true）；多图与空文本在构造阶段仍被拒绝',
        observed: { textOnly: textOnly.kind, none: none.kind, withImage: withImage.kind, parts: parts.length },
      };
    },
  },
];

module.exports = { GROUP, CASES };
