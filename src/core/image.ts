/**
 * 图片魔数校验与真实 MIME 识别：
 *   - 只认主流视觉模型普遍支持的四种格式：PNG / JPEG / GIF / WebP。
 *   - 按真实文件头字节判断，不盲信扩展名，防止损坏文件、截断文件或假后缀图片进入会话后
 *     让模型接口持续返回 400（unsupported image）并锁死整条会话。
 */

export type SupportedImageMime = 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp'

/** 校验并识别缓冲区真实图片格式；无法识别或结构明显损坏时返回 null */
export function detectImageMime(buf: Buffer): SupportedImageMime | null {
  if (!buf || buf.length < 4) return null

  // PNG: 8 字节签名 + 至少 16 字节 IHDR（len + 'IHDR' + width + height）
  if (
    buf.length >= 24 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a &&
    buf[12] === 0x49 &&
    buf[13] === 0x48 &&
    buf[14] === 0x44 &&
    buf[15] === 0x52
  ) {
    const w = buf.readUInt32BE(16)
    const h = buf.readUInt32BE(20)
    if (w > 0 && h > 0) return 'image/png'
    return null
  }

  // JPEG: SOI (FF D8) + 至少一个合法段标记前缀 (FF)
  if (buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return 'image/jpeg'
  }

  // GIF: GIF87a 或 GIF89a（至少包含 6 字节签名 + 4 字节逻辑屏宽高）
  if (
    buf.length >= 10 &&
    buf[0] === 0x47 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x38 &&
    (buf[4] === 0x37 || buf[4] === 0x39) &&
    buf[5] === 0x61
  ) {
    const w = buf.readUInt16LE(6)
    const h = buf.readUInt16LE(8)
    if (w > 0 && h > 0) return 'image/gif'
    return null
  }

  // WebP: RIFF....WEBP
  if (
    buf.length >= 12 &&
    buf[0] === 0x52 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x46 &&
    buf[8] === 0x57 &&
    buf[9] === 0x45 &&
    buf[10] === 0x42 &&
    buf[11] === 0x50
  ) {
    return 'image/webp'
  }

  return null
}

/** 校验图片缓冲区的大小与魔数，返回真实 MIME 或失败原因 */
export function validateImageBuffer(
  buf: Buffer,
  maxBytes?: number,
): { ok: true; mime: SupportedImageMime } | { ok: false; reason: string } {
  if (!buf || buf.length === 0) return { ok: false, reason: '图片文件为空（0 字节）' }
  if (maxBytes !== undefined && buf.length > maxBytes) {
    return { ok: false, reason: `图片体积 ${buf.length} 字节超过上限 ${maxBytes} 字节` }
  }
  const mime = detectImageMime(buf)
  if (!mime) {
    return { ok: false, reason: `文件头不是有效的 PNG / JPEG / WebP / GIF 图片（共 ${buf.length} 字节，可能已损坏或并非图片）` }
  }
  return { ok: true, mime }
}
