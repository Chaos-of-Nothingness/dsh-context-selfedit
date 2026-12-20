/**
 * Oversized-image guard (v0.18).
 *
 * The provider behind the commandcode route rejects a request with
 * `400 invalid_request_error` once it carries a single image above roughly
 * 0.7–0.9 MB (observed: 653 KB accepted, 888 KB and 1.74 MB rejected). DSH's
 * own `maxRequestImages` budget only caps the *number* of retained images;
 * a single fresh screenshot can still exceed the byte limit and brick the
 * session (every later request includes it again).
 *
 * This module works on the request copy only. Image blocks whose attachment
 * is larger than `maxImageBytes` are replaced by a short text placeholder so
 * the outgoing request stays accepted; the session log, the attachment files
 * and the original request object stay untouched. The model is told (through
 * a transient notice appended by index.js) that the image was omitted and
 * that it can crop/shrink and read it again.
 */

export const DEFAULT_MAX_IMAGE_BYTES = 700_000

/** Normalize the optional imageGuard config block. */
export function normalizeImageGuardConfig(raw) {
  if (raw === undefined) return { enabled: true, maxImageBytes: DEFAULT_MAX_IMAGE_BYTES }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new TypeError('imageGuard 必须是对象')
  }
  for (const key of Object.keys(raw)) {
    if (key !== 'enabled' && key !== 'maxImageBytes') throw new TypeError(`imageGuard.${key} 不是支持的配置项`)
  }
  if (raw.enabled !== undefined && typeof raw.enabled !== 'boolean') {
    throw new TypeError('imageGuard.enabled 必须是布尔值')
  }
  const maxImageBytes = raw.maxImageBytes === undefined ? DEFAULT_MAX_IMAGE_BYTES : raw.maxImageBytes
  if (!Number.isInteger(maxImageBytes) || maxImageBytes < 1) {
    throw new TypeError('imageGuard.maxImageBytes 必须是正整数')
  }
  return { enabled: raw.enabled !== false, maxImageBytes }
}

/** Byte size of an image block, from its attachment metadata or top-level field. */
export function imageBlockBytes(block) {
  if (block === null || typeof block !== 'object') return undefined
  for (const value of [block.attachment?.bytes, block.bytes]) {
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value
  }
  return undefined
}

/** Human-readable description of one omitted image. */
export function describeOmittedImage(image) {
  const name = typeof image.name === 'string' && image.name.length > 0 ? image.name : 'image'
  const dimensions = Number.isFinite(image.width) && Number.isFinite(image.height) ? `，${image.width}×${image.height}` : ''
  return `- ${name}（${image.bytes} 字节${dimensions}）`
}

/** Transient warning telling the model which images were omitted and why. */
export function formatImageGuardNotice(dropped, maxImageBytes) {
  if (!Array.isArray(dropped) || dropped.length === 0) return ''
  const lines = dropped.slice(0, 5).map(describeOmittedImage)
  const more = dropped.length > 5 ? `\n…另有 ${dropped.length - 5} 张` : ''
  return [
    '<context_manager_warning>',
    `已从本次请求中自动省略 ${dropped.length} 张超过单图大小上限（${maxImageBytes} 字节）的图片：`,
    ...lines,
    more,
    '提供方会以 400 拒绝含超大图片的请求。被省略的图片文件与会话日志都没有改动，只是本轮模型看不到它们；如需查看，请裁剪或缩小后重新用 read_image 读取。',
    '</context_manager_warning>',
  ].filter((line) => line !== '').join('\n')
}

/**
 * Replace every image block larger than the configured limit with a text
 * placeholder, in a copied request. Returns the input object untouched when
 * no image needs to be omitted.
 *
 * @param {object} options LLM request options
 * @param {{ enabled?: boolean, maxImageBytes?: number }} [config]
 * @returns {{ options: object, dropped: { messageIndex: number, blockIndex: number, bytes: number, name?: string, width?: number, height?: number, mediaType?: string, attachmentId?: string }[] }}
 */
export function guardOversizedImages(options, config) {
  const settings = config?.enabled === false ? undefined : {
    maxImageBytes: Number.isInteger(config?.maxImageBytes) && config.maxImageBytes > 0 ? config.maxImageBytes : DEFAULT_MAX_IMAGE_BYTES,
  }
  if (settings === undefined || options === null || typeof options !== 'object' || !Array.isArray(options.messages)) {
    return { options, dropped: [] }
  }
  let messages = options.messages
  const dropped = []
  for (let messageIndex = 0; messageIndex < messages.length; messageIndex++) {
    const message = messages[messageIndex]
    if (message === null || typeof message !== 'object' || !Array.isArray(message.content)) continue
    const content = message.content
    let nextContent
    for (let blockIndex = 0; blockIndex < content.length; blockIndex++) {
      const block = content[blockIndex]
      if (block === null || typeof block !== 'object' || block.type !== 'image' || block.offloaded === true) continue
      const bytes = imageBlockBytes(block)
      if (bytes === undefined || bytes <= settings.maxImageBytes) continue
      if (nextContent === undefined) nextContent = content.slice()
      const info = {
        messageIndex,
        blockIndex,
        bytes,
        ...(typeof block.attachment?.name === 'string' ? { name: block.attachment.name } : {}),
        ...(Number.isFinite(block.attachment?.width) ? { width: block.attachment.width } : {}),
        ...(Number.isFinite(block.attachment?.height) ? { height: block.attachment.height } : {}),
        ...(typeof block.attachment?.mediaType === 'string' ? { mediaType: block.attachment.mediaType } : {}),
        ...(typeof block.attachment?.attachmentId === 'string' ? { attachmentId: block.attachment.attachmentId } : {}),
      }
      dropped.push(info)
      nextContent[blockIndex] = {
        type: 'text',
        text: `[图片已自动省略：${info.name ?? 'image'}，${bytes} 字节，超过单图上限 ${settings.maxImageBytes} 字节。如需查看，请裁剪或缩小后重新用 read_image 读取。]`,
      }
    }
    if (nextContent !== undefined) {
      if (messages === options.messages) messages = messages.slice()
      messages[messageIndex] = { ...message, content: nextContent }
    }
  }
  if (messages === options.messages) return { options, dropped: [] }
  return { options: { ...options, messages }, dropped }
}
