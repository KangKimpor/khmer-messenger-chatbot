import { buildUserParts, generateKhmerReply } from './gemini.js';
import { downloadMedia } from './media.js';
import { sendSenderAction, sendTextMessage } from './messenger.js';

const RESET_COMMANDS = new Set(['/reset', 'reset', 'ចាប់ផ្តើមថ្មី', 'សម្អាត']);
const MAX_CONCURRENT_DOWNLOADS = 4;

const KHMER_MESSAGES = {
  resetDone: 'បាទ! បានសម្អាតប្រវត្តិសន្ទនារួចរាល់ហើយ។ តើខ្ញុំអាចជួយអ្វីបានខ្លះ? 😊',
  mediaTooLarge: 'សូមអភ័យទោស សំឡេង ឬរូបភាពនេះមានទំហំធំពេក។ សូមផ្ញើឱ្យខ្លីជាងនេះ ឬវាយជាអក្សរជំនួស។',
  mediaDownloadFailed: 'សូមអភ័យទោស ខ្ញុំមិនអាចទាញយកសំឡេង ឬរូបភាពនេះបានទេ។ សូមសាកល្បងផ្ញើម្តងទៀត ឬវាយជាអក្សរជំនួស។',
  unsupportedAttachment: 'សូមអភ័យទោស ខ្ញុំអាចយល់បានតែសារជាអក្សរ សំឡេង (Voice Message) និងរូបភាពប៉ុណ្ណោះ។',
  rateLimited: 'សូមអភ័យទោស បច្ចុប្បន្នប្រព័ន្ធកំពុងមានអ្នកប្រើប្រាស់ច្រើន។ សូមសាកល្បងផ្ញើម្តងទៀតបន្តិចទៀតណា។',
  genericError: 'សូមអភ័យទោស មានបញ្ហាបច្ចេកទេសបន្តិច។ សូមសាកល្បងផ្ញើម្តងទៀត ឬរង់ចាំបុគ្គលិកយើងខ្ញុំឆ្លើយតប។',
};

function summarizeUserInput(text, mediaItems) {
  const tags = [];
  for (const item of mediaItems) {
    if (item.kind === 'audio') tags.push('[អតិថិជនបានផ្ញើសារជាសំឡេង]');
    if (item.kind === 'image') tags.push('[អតិថិជនបានផ្ញើរូបភាព]');
  }
  const cleanText = (text || '').trim();
  if (tags.length && cleanText) return `${tags.join(' ')} ${cleanText}`;
  if (tags.length) return tags.join(' ');
  return cleanText;
}

/**
 * Downloads media attachments concurrently (up to `MAX_CONCURRENT_DOWNLOADS`),
 * enforcing an aggregate `maxMediaBytes` cap across all attachments in real time
 * and preserving original attachment order.
 */
async function downloadAttachmentsParallel(downloadTasks, { maxMediaBytes, downloadFn }) {
  const byteBudget = { used: 0, declared: 0, limit: maxMediaBytes };
  const batchAbort = new AbortController();
  const results = new Array(downloadTasks.length).fill(null);

  let nextIdx = 0;
  let totalBytes = 0;
  let sizeExceeded = false;
  let sawDownloadError = false;

  const workerCount = Math.min(MAX_CONCURRENT_DOWNLOADS, downloadTasks.length);
  const workers = Array.from({ length: workerCount }, async () => {
    while (true) {
      if (sizeExceeded || batchAbort.signal.aborted) return;
      const idx = nextIdx++;
      if (idx >= downloadTasks.length) return;

      const task = downloadTasks[idx];
      const remainingAtStart = Math.max(0, maxMediaBytes - totalBytes);
      if (remainingAtStart <= 0) {
        sizeExceeded = true;
        batchAbort.abort();
        return;
      }

      try {
        const downloaded = await downloadFn(task.url, {
          kind: task.type,
          maxBytes: remainingAtStart,
          byteBudget,
          signal: batchAbort.signal,
        });

        const itemBytes = downloaded.bytes ?? downloaded.buffer?.length ?? 0;
        totalBytes += itemBytes;
        if (totalBytes > maxMediaBytes) {
          sizeExceeded = true;
          batchAbort.abort();
          return;
        }
        results[idx] = { kind: task.type, ...downloaded };
      } catch (err) {
        if (sizeExceeded) return;
        console.error(`[media] Failed to download ${task.type}:`, err.message);
        if (err.message?.includes('size limit')) {
          sizeExceeded = true;
          batchAbort.abort();
          return;
        }
        sawDownloadError = true;
      }
    }
  });

  await Promise.all(workers);

  return {
    mediaItems: results.filter(Boolean),
    sizeExceeded,
    sawDownloadError,
  };
}

/**
 * Processes a single Messenger webhook messaging event.
 */
export async function handleMessagingEvent({
  event,
  config,
  systemPrompt,
  store,
  deps = {},
}) {
  const senderId = event?.sender?.id;
  if (!senderId) return { handled: false, reason: 'missing_sender' };

  const message = event?.message;
  const postback = event?.postback;

  // Ignore echo messages sent by the Page itself to prevent reply loops.
  if (message?.is_echo) return { handled: false, reason: 'echo' };

  // Deduplicate webhook retries from Meta.
  const messageId = message?.mid || (postback ? `pb:${senderId}:${event.timestamp}` : null);
  if (messageId && !store.markIfNew(messageId)) {
    return { handled: false, reason: 'duplicate' };
  }

  let incomingText = '';
  const attachments = [];

  if (message) {
    incomingText = message.quick_reply?.payload || message.text || '';
    if (Array.isArray(message.attachments)) {
      attachments.push(...message.attachments);
    }
  } else if (postback) {
    incomingText = postback.payload || postback.title || '';
  } else {
    return { handled: false, reason: 'unsupported_event' };
  }

  const trimmed = incomingText.trim();
  const safeSendText = deps.sendTextMessage || sendTextMessage;
  const safeSendAction = deps.sendSenderAction || sendSenderAction;
  const safeDownloadMedia = deps.downloadMedia || downloadMedia;
  const safeGenerate = deps.generateKhmerReply || generateKhmerReply;

  const notifyAction = async (action) => {
    try {
      await safeSendAction({
        recipientId: senderId,
        action,
        pageAccessToken: config.metaPageAccessToken,
        graphVersion: config.metaGraphVersion,
      });
    } catch (err) {
      console.warn(`[messenger] sender_action(${action}) failed:`, err.message);
    }
  };

  let indicatorPromise = null;

  const reply = async (text) => {
    // Ensure mark_seen/typing_on complete before sending the final reply so
    // typing_on can never arrive after the message and leave a stuck indicator.
    if (indicatorPromise) {
      await indicatorPromise;
    }
    await safeSendText({
      recipientId: senderId,
      text,
      pageAccessToken: config.metaPageAccessToken,
      graphVersion: config.metaGraphVersion,
    });
  };

  // Support quick reset command in Khmer or English.
  if (attachments.length === 0 && RESET_COMMANDS.has(trimmed.toLowerCase())) {
    store.clear(senderId);
    await reply(KHMER_MESSAGES.resetDone);
    return { handled: true, reply: KHMER_MESSAGES.resetDone, reset: true };
  }

  // Classify attachments synchronously before touching the network.
  const downloadTasks = [];
  let sawUnsupported = false;

  for (const att of attachments) {
    const type = att?.type;
    const url = att?.payload?.url;

    if ((type === 'audio' || type === 'image') && url) {
      downloadTasks.push({ type, url });
    } else if (type === 'fallback' || type === 'location') {
      if (att.title && !incomingText.trim()) {
        incomingText = att.title;
      }
      if (type === 'location' && att.payload?.coordinates && !incomingText.trim()) {
        const { lat, long } = att.payload.coordinates;
        incomingText = `អតិថិជនបានផ្ញើទីតាំង: ${lat}, ${long}`;
      }
    } else {
      sawUnsupported = true;
    }
  }

  if (!incomingText.trim() && downloadTasks.length === 0) {
    if (sawUnsupported) {
      await reply(KHMER_MESSAGES.unsupportedAttachment);
      return { handled: true, reply: KHMER_MESSAGES.unsupportedAttachment, error: 'unsupported_media' };
    }
    return { handled: false, reason: 'empty_message' };
  }

  // Fire mark_seen -> typing_on concurrently with media download & Gemini inference
  // instead of blocking the critical path on two serial Graph API round-trips.
  indicatorPromise = (async () => {
    await notifyAction('mark_seen');
    await notifyAction('typing_on');
  })();

  let mediaItems = [];
  let sawMediaDownloadError = false;

  if (downloadTasks.length > 0) {
    const dl = await downloadAttachmentsParallel(downloadTasks, {
      maxMediaBytes: config.maxMediaBytes,
      downloadFn: safeDownloadMedia,
    });
    if (dl.sizeExceeded) {
      await reply(KHMER_MESSAGES.mediaTooLarge);
      return { handled: true, reply: KHMER_MESSAGES.mediaTooLarge, error: 'media_too_large' };
    }
    mediaItems = dl.mediaItems;
    sawMediaDownloadError = dl.sawDownloadError;
  }

  if (!incomingText.trim() && mediaItems.length === 0) {
    if (sawMediaDownloadError) {
      await reply(KHMER_MESSAGES.mediaDownloadFailed);
      return { handled: true, reply: KHMER_MESSAGES.mediaDownloadFailed, error: 'media_download_failed' };
    }
    return { handled: false, reason: 'empty_message' };
  }

  try {
    const history = store.getHistory(senderId);
    const userParts = buildUserParts({ text: incomingText, mediaItems });
    const result = await safeGenerate({
      apiKey: config.geminiApiKey,
      model: config.geminiModel,
      fallbackModel: config.geminiFallbackModel,
      systemPrompt,
      history,
      userParts,
    });

    const userSummary = summarizeUserInput(incomingText, mediaItems);
    store.appendTurn(senderId, userSummary, result.text);
    await reply(result.text);

    return { handled: true, reply: result.text, model: result.model };
  } catch (err) {
    console.error('[handler] Failed to generate/send reply:', err.message);
    const fallbackReply =
      err.status === 429 ? KHMER_MESSAGES.rateLimited : KHMER_MESSAGES.genericError;
    try {
      await reply(fallbackReply);
    } catch (sendErr) {
      console.error('[handler] Failed to send error fallback:', sendErr.message);
    }
    return { handled: true, reply: fallbackReply, error: err.message };
  }
}
