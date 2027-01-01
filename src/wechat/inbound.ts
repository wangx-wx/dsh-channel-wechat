/**
 * Reading one inbound message.
 *
 * Pure and defensive: the wire types mark almost every field optional, so each
 * read decides what an absent value means. Two decisions are worth stating
 * because the opposite is plausible:
 *
 *  - The bot's own echo and in-progress placeholders are dropped. Every reply
 *    returns through `getUpdates`, and a channel that treats its own output as
 *    input answers itself.
 *  - A message with no `context_token` is still delivered. The protocol's
 *    client logs a warning and continues; dropping the message would instead
 *    lose something the user typed.
 *
 * @module dsh-channel-wechat/wechat/inbound
 */

import { MessageItemType, MessageState, MessageType, type MessageItem, type WeixinMessage } from './types.ts'

export type { MessageItem, WeixinMessage } from './types.ts'

/**
 * What a message that parsed to nothing is delivered as.
 *
 * A sentinel, not content: it exists so a blank bubble is never sent for a
 * message that yielded no text. It must therefore never be copied anywhere that
 * describes what a message SAID - doing so claims the sender wrote it.
 */
export const EMPTY_MESSAGE_PLACEHOLDER = '(空消息)'

/** Which media an item carries. */
export type MediaKind = 'image' | 'voice' | 'file' | 'video'

/**
 * One downloadable media object, named but not fetched.
 *
 * Parsing stops at the descriptor: this module is pure and reaches no network,
 * so the bytes are the download path's job. `aesKeyBase64` is the *normalized*
 * key, already in the one encoding {@link parseAesKey} accepts, because the wire
 * spells it two different ways depending on the media type.
 */
export interface InboundMedia {
  /** Which item produced this. */
  kind: MediaKind
  /** The download parameter, or `''` when only a `full_url` was sent. */
  encryptQueryParam: string
  /** The key, in the single encoding the download path accepts. */
  aesKeyBase64?: string
  /** A complete URL the sender provided, preferred over building one. */
  fullUrl?: string
  /** The sender's filename, for a file. */
  name?: string
  /** The plaintext byte count the sender reports, for a file. */
  size?: number
}

/** A message worth handing to the agent. */
export interface InboundMessage {
  /** The other party; also the session-mapping key. */
  peerId: string
  /** Text to deliver, or a short label when the message carried only media. */
  text: string
  /** The token a reply must echo, when the server issued one. */
  contextToken: string | undefined
  /** Correlates the reply with this message. */
  messageId: number | undefined
  /** Media to fetch before delivering, in item order; absent when there is none. */
  media?: readonly InboundMedia[]
  /**
   * The text of the message this one quotes, when it quotes one.
   *
   * DSH messages have no quote field, so this travels as part of the text the
   * model reads - without it a reply like "这个呢?" arrives with no referent.
   */
  quote?: string
  /**
   * Whether the message referenced another, even if its text could not be read.
   *
   * `quote` alone cannot express this: "no reference" and "a reference whose
   * content never arrived" both leave it undefined, and they are different
   * situations - one hides a reply context from the model, the other is an
   * ordinary message. Keeping them apart is also what makes a wire shape
   * diagnosable from a log instead of requiring a phone screenshot.
   */
  quoted?: true
}

/**
 * Read one wire message.
 * @param message - the message as `getUpdates` returned it.
 * @returns the parsed message, or `undefined` when it is not user input.
 */
export function parseInboundMessage(message: WeixinMessage): InboundMessage | undefined {
  // `message_type` absent is treated as a user message: the protocol documents
  // 1 as user, and a message with no sender is rejected just below anyway.
  if (message.message_type === MessageType.BOT) return undefined
  if (message.message_state === MessageState.GENERATING) return undefined

  const peerId = message.from_user_id?.trim() ?? ''
  if (peerId === '') return undefined

  const media = mediaFromItems(message.item_list)
  const quote = quoteFromItems(message.item_list)
  const quoted = hasReference(message.item_list)
  return {
    peerId,
    text: bodyFromItems(message.item_list),
    contextToken: message.context_token,
    messageId: message.message_id ?? message.seq,
    // Absent rather than empty, so the common text-only message has one obvious
    // thing to check before any download work starts.
    ...(media.length === 0 ? {} : { media }),
    ...(quote === undefined ? {} : { quote }),
    ...(quoted ? { quoted: true as const } : {}),
  }
}

/** The content-free shape of one wire message, for a diagnosis log. */
export interface InboundWireTrace {
  /** Wire message id, when numeric (never the text). */
  messageId?: number
  /** Server sequence number, when numeric. */
  seq?: number
  /** `1` user / `2` bot, as sent. */
  messageType?: number
  /** `0` new / `1` generating / `2` finished, as sent. */
  messageState?: number
  /** Top-level field NAMES only. */
  fields: string[]
  /** Per item: type and field names; text is represented by its length only. */
  items: {
    type?: number
    fields: string[]
    textLength?: number
    voiceTextLength?: number
    isCompleted?: boolean
  }[]
}

/**
 * Describe what a getUpdates message looks like without copying what it says.
 *
 * A missing inbound message cannot be reconstructed from a session log - if it
 * never reached the session there is nothing there. This record is small and
 * content-free on purpose: enums, field names and text lengths distinguish a
 * text item from a voice item, a finished message from a generating one, and a
 * new field from a familiar shape, without writing the user's words or a token
 * to disk.
 * @param message - the raw wire message.
 * @returns the metadata to log.
 */
export function traceInboundMessage(message: WeixinMessage): InboundWireTrace {
  const top = message as unknown as Record<string, unknown>
  const items = message.item_list ?? []
  return {
    ...(typeof message.message_id === 'number' ? { messageId: message.message_id } : {}),
    ...(typeof message.seq === 'number' ? { seq: message.seq } : {}),
    ...(typeof message.message_type === 'number' ? { messageType: message.message_type } : {}),
    ...(typeof message.message_state === 'number' ? { messageState: message.message_state } : {}),
    fields: Object.keys(top).sort(),
    items: items.map(item => {
      const raw = item as unknown as Record<string, unknown>
      const text = item.text_item?.text
      const voiceText = item.voice_item?.text
      return {
        ...(typeof item.type === 'number' ? { type: item.type } : {}),
        fields: Object.keys(raw).sort(),
        ...(typeof text === 'string' ? { textLength: text.length } : {}),
        ...(typeof voiceText === 'string' ? { voiceTextLength: voiceText.length } : {}),
        ...(typeof item.is_completed === 'boolean' ? { isCompleted: item.is_completed } : {}),
      }
    }),
  }
}

/**
 * Whether any item references another message.
 *
 * Separate from {@link quoteFromItems} because a reference can exist whose text
 * this client cannot read, and that case has to stay distinguishable from
 * "references nothing".
 * @param items - the message's items, in order.
 * @returns whether a reference is present.
 */
export function hasReference(items: MessageItem[] | undefined): boolean {
  return (items ?? []).some(item => item.ref_msg !== undefined)
}

/**
 * Read the quoted text out of a message's items.
 *
 * The reference is a property of the ITEM that replies, and its content is
 * inline - so no lookup is needed and no server id is involved. This is why the
 * quote path is independent of the message-id representation.
 *
 * A reference carrying only `svr_id` (a newer client's shape) names content this
 * client never stored, so it yields no quote rather than an invented one.
 * @param items - the message's items, in order.
 * @returns the quoted text, or `undefined` when the message quotes nothing.
 */
export function quoteFromItems(items: MessageItem[] | undefined): string | undefined {
  for (const item of items ?? []) {
    const ref = item.ref_msg
    if (ref === undefined) continue
    const parts: string[] = []
    // The title is the server's summary and the body is the content; the
    // protocol's own reader keeps both, joined, because either can be the only
    // one present.
    if (ref.title !== undefined && ref.title.trim() !== '') parts.push(ref.title.trim())
    if (ref.message_item !== undefined) {
      // Deliberately NOT `bodyFromItems`: that reader substitutes
      // `EMPTY_MESSAGE_PLACEHOLDER` for content it cannot read, which is right
      // for a whole message and wrong here - copying it into the quote text
      // claims the quoted message said "(空消息)". A quote with nothing readable
      // contributes nothing.
      const body = contentFromItem(ref.message_item)
      if (body !== undefined) parts.push(body)
    }
    if (parts.length > 0) return parts.join(' | ')
  }
  return undefined
}

/**
 * Read every downloadable object out of a message's items.
 *
 * An item that names no object is skipped: the label in {@link bodyFromItems}
 * still stands, but there is nothing to fetch.
 * @param items - the message's items, in order.
 * @returns one descriptor per downloadable object, in item order.
 */
export function mediaFromItems(items: MessageItem[] | undefined): InboundMedia[] {
  const found: InboundMedia[] = []
  for (const item of items ?? []) {
    const media = mediaFromItem(item)
    if (media !== undefined) found.push(media)
  }
  return found
}

/** Read one item's media, or `undefined` when it names no object. */
function mediaFromItem(item: MessageItem): InboundMedia | undefined {
  if (item.type === MessageItemType.IMAGE) {
    const image = item.image_item
    const ref = image?.media
    if (ref === undefined) return undefined
    // The item-level `aeskey` is the raw key as hex while `media.aes_key` is
    // base64, and the item-level one wins. Converting here means the download
    // path sees a single encoding: handing `parseAesKey` bare hex would make it
    // read the ASCII characters as key bytes and decrypt to garbage.
    const key = image?.aeskey === undefined
      ? ref.aes_key
      : Buffer.from(image.aeskey, 'hex').toString('base64')
    return { kind: 'image', ...commonRef(ref, key) }
  }
  if (item.type === MessageItemType.VOICE) {
    const ref = item.voice_item?.media
    if (ref === undefined) return undefined
    return { kind: 'voice', ...commonRef(ref, ref.aes_key) }
  }
  if (item.type === MessageItemType.FILE) {
    const file = item.file_item
    const ref = file?.media
    if (ref === undefined) return undefined
    return {
      kind: 'file',
      ...commonRef(ref, ref.aes_key),
      ...(file?.file_name === undefined ? {} : { name: file.file_name }),
      // A decimal string on the wire, because the protocol avoids floats for
      // byte counts. A value that is not a number is dropped rather than
      // becoming NaN.
      ...(file?.len === undefined || !/^\d+$/u.test(file.len) ? {} : { size: Number(file.len) }),
    }
  }
  if (item.type === MessageItemType.VIDEO) {
    const ref = item.video_item?.media
    if (ref === undefined) return undefined
    return { kind: 'video', ...commonRef(ref, ref.aes_key) }
  }
  return undefined
}

/**
 * The fields every media kind shares.
 *
 * Split out so the four kinds cannot disagree about how a reference is read - a
 * `full_url` missed for one kind is a download that fails for no visible reason.
 * @param ref - the CDN reference from the wire.
 * @param aesKeyBase64 - the already-normalized key, when the item carried one.
 * @returns the descriptor fields common to all kinds.
 */
function commonRef(
  ref: { encrypt_query_param?: string; full_url?: string },
  aesKeyBase64: string | undefined,
): Omit<InboundMedia, 'kind'> {
  return {
    encryptQueryParam: ref.encrypt_query_param ?? '',
    ...(aesKeyBase64 === undefined ? {} : { aesKeyBase64 }),
    // Only a non-empty URL is usable; an empty string would be preferred over
    // building one and then fail.
    ...(ref.full_url === undefined || ref.full_url === '' ? {} : { fullUrl: ref.full_url }),
  }
}

/**
 * Render a message body as text.
 *
 * The protocol puts a voice transcription in the voice item's own `text`, so
 * reading only `text_item` would drop voice messages. A body with neither text
 * nor a known media item still yields a label, because an empty string would
 * reach the agent as a blank message nobody sent.
 * @param items - the message's items, in order.
 * @returns the text to deliver.
 */
export function bodyFromItems(items: MessageItem[] | undefined): string {
  if (items === undefined || items.length === 0) return EMPTY_MESSAGE_PLACEHOLDER
  for (const item of items) {
    // Text wins over any media in the same message, matching the protocol's
    // documented precedence.
    if (item.type === MessageItemType.TEXT) {
      const text = item.text_item?.text
      if (typeof text === 'string' && text !== '') return text
    }
    if (item.type === MessageItemType.VOICE) {
      const text = item.voice_item?.text
      if (typeof text === 'string' && text !== '') return text
    }
  }
  for (const item of items) {
    const label = mediaLabel(item)
    if (label !== undefined) return label
  }
  return EMPTY_MESSAGE_PLACEHOLDER
}

/**
 * Read what one item actually says, or `undefined` when it says nothing.
 *
 * Distinct from {@link bodyFromItems} in its failure mode, which is the whole
 * point: this returns `undefined` for unreadable content instead of a
 * placeholder, so a caller that composes text from it never attributes words to
 * a sender who wrote none.
 * @param item - the item to read.
 * @returns the item's text or media label, or `undefined` for no content.
 */
export function contentFromItem(item: MessageItem): string | undefined {
  // Text wins over media in the same item, matching the protocol's documented
  // precedence.
  if (item.type === MessageItemType.TEXT) {
    const text = item.text_item?.text
    if (typeof text === 'string' && text !== '') return text
  }
  if (item.type === MessageItemType.VOICE) {
    const text = item.voice_item?.text
    if (typeof text === 'string' && text !== '') return text
  }
  return mediaLabel(item)
}

/** A short description of a media item, for a message that carries no text. */
function mediaLabel(item: MessageItem): string | undefined {
  switch (item.type) {
    case MessageItemType.IMAGE:
      return '[图片]'
    case MessageItemType.VOICE:
      return '[语音]'
    case MessageItemType.FILE:
      return item.file_item?.file_name === undefined ? '[文件]' : `[文件] ${item.file_item.file_name}`
    case MessageItemType.VIDEO:
      return '[视频]'
    default:
      return undefined
  }
}
