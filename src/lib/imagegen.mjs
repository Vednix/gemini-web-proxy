import crypto from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isBlankImage } from './blank-image.mjs';
import { resolveModelRequest } from './models.mjs';
import { isGeminiServerExtensionError } from './emulate.mjs';
import { classifyMediaRefusal } from './refusal.mjs';

const SIZE_TO_RATIO = {
  '1024x1024': '1:1',
  '512x512': '1:1',
  '1792x1024': '16:9',
  '1536x1024': '16:9',
  '1280x720': '16:9',
  '1024x1792': '9:16',
  '1024x1536': '9:16',
  '720x1280': '9:16',
  '1024x768': '4:3',
  '768x1024': '3:4',
};

export function aspectRatioFromSize(size, explicitAspectRatio = '') {
  if (explicitAspectRatio && /^\d+:\d+$/.test(String(explicitAspectRatio).trim())) {
    return String(explicitAspectRatio).trim();
  }
  if (size && SIZE_TO_RATIO[String(size).trim()]) {
    return SIZE_TO_RATIO[String(size).trim()];
  }
  return '1:1';
}


/**
 * Run a media turn, retrying once when Gemini answers with one of its transient error banners
 * ("Sorry, something went wrong", "I'm having a hard time fulfilling your request") instead of
 * media. Seen live on image and video turns on 2026-11-30.
 */
export async function generateMediaTurn(engine, options, attempts = 2) {
  let turn = null;
  for (let i = 1; i <= attempts; i++) {
    turn = await engine.generateTurn(options);
    if ((turn.mediaUrls || []).length > 0 || !isGeminiServerExtensionError(turn.text || '')) return turn;
  }
  return turn;
}

export function upgradeGoogleImageUrl(urlStr) {
  const s = String(urlStr || '').trim();
  if (!s) return s;
  if (!s.includes('googleusercontent.com') && !s.includes('ggpht.com')) return s;
  if (/=s\d+[^/]*$/.test(s)) return s.replace(/=s\d+[^/]*$/, '=s2048');
  if (/=w\d+-h\d+[^/]*$/.test(s)) return s.replace(/=w\d+-h\d+[^/]*$/, '=s2048');
  if (/=[a-zA-Z]\d+/.test(s)) return s;
  return `${s}=s2048`;
}

export function parseMultipartFormData(contentType, bodyBuffer) {
  const boundaryMatch = String(contentType || '').match(/boundary=(?:"([^"]+)"|([^;\s]+))/i);
  if (!boundaryMatch) {
    throw new Error('Missing multipart/form-data boundary');
  }
  const boundary = boundaryMatch[1] || boundaryMatch[2];
  const raw = bodyBuffer.toString('latin1');
  const delimiter = `--${boundary}`;
  const sections = raw.split(delimiter).slice(1, -1);

  const fields = {};
  const files = [];

  for (const section of sections) {
    const cleaned = section.startsWith('\r\n') ? section.slice(2) : section;
    const headerEnd = cleaned.indexOf('\r\n\r\n');
    if (headerEnd < 0) continue;

    const headerBlock = cleaned.slice(0, headerEnd);
    let contentPart = cleaned.slice(headerEnd + 4);
    if (contentPart.endsWith('\r\n')) contentPart = contentPart.slice(0, -2);

    const dispMatch = headerBlock.match(/Content-Disposition:\s*form-data;\s*([^\r\n]+)/i);
    if (!dispMatch) continue;
    const nameMatch = dispMatch[1].match(/\bname="([^"]+)"/i);
    const filenameMatch = dispMatch[1].match(/\bfilename="([^"]*)"/i);
    const typeMatch = headerBlock.match(/Content-Type:\s*([^\r\n;]+)/i);

    const fieldName = nameMatch?.[1] || 'file';
    if (filenameMatch) {
      files.push({
        fieldName,
        filename: filenameMatch[1] || 'upload.png',
        mimeType: typeMatch?.[1]?.trim() || 'image/png',
        buffer: Buffer.from(contentPart, 'latin1'),
      });
    } else {
      fields[fieldName] = Buffer.from(contentPart, 'latin1').toString('utf8');
    }
  }

  return { fields, files };
}

async function downloadBestImage(engine, url) {
  const candidates = [];
  const upgraded = upgradeGoogleImageUrl(url);
  if (upgraded && upgraded !== url) candidates.push(upgraded);
  candidates.push(url);

  let lastErr;
  for (const candidate of candidates) {
    try {
      const media = await engine.fetchMediaBase64(candidate);
      if (media?.base64) {
        return {
          ...media,
          sourceUrl: candidate,
          buffer: Buffer.from(media.base64, 'base64'),
        };
      }
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error('Failed to download generated image');
}

function stageImageBuffer(buffer, mimeType = 'image/png') {
  const stageDir = path.join(os.tmpdir(), `gemini-web-edit-${crypto.randomUUID()}`);
  const cleanup = () => {
    try {
      rmSync(stageDir, { recursive: true, force: true });
    } catch {}
  };
  try {
    mkdirSync(stageDir, { recursive: true });
    const ext = mimeType.includes('jpeg') || mimeType.includes('jpg')
      ? 'jpg'
      : mimeType.includes('webp')
        ? 'webp'
        : 'png';
    const filePath = path.join(stageDir, `input.${ext}`);
    writeFileSync(filePath, buffer);
    return {
      filePath,
      cleanup,
    };
  } catch (err) {
    cleanup();
    throw err;
  }
}

/**
 * The proxy keeps no media on disk: every image is answered in memory, either as
 * base64 (`b64_json`, the default) or as a `data:` URL (`response_format: "url"`).
 * Saving files is the client's job (for example the gemini-web-mcp tools).
 */
export function mediaItem(base64, mimeType, responseFormat = 'b64_json', extra = {}) {
  const mime = String(mimeType || 'image/png').split(';')[0].trim() || 'image/png';
  if (String(responseFormat || 'b64_json').toLowerCase() === 'url') {
    return { url: `data:${mime};base64,${base64}`, mime_type: mime, ...extra };
  }
  return { b64_json: base64, mime_type: mime, ...extra };
}

async function downloadFirstNonBlankImage(engine, imageUrls) {
  let lastDownloadErr = null;
  let sawBlank = false;
  const keepRefused = process.env.GEMINI_WEB_IMAGE_KEEP_REFUSED === '1';

  for (const url of imageUrls) {
    try {
      const downloaded = await downloadBestImage(engine, url);
      if (!keepRefused && isBlankImage(downloaded.buffer) === true) {
        sawBlank = true;
        continue;
      }
      return downloaded;
    } catch (err) {
      lastDownloadErr = err;
    }
  }

  if (sawBlank) {
    const err = new Error('Gemini returned a blank or all-black image (refused or failed generation).');
    err.statusCode = 400;
    err.errorType = 'image_generation_user_error';
    err.errorCode = 'content_policy_violation';
    throw err;
  }
  throw lastDownloadErr || new Error('Failed to download generated image');
}

export function listImageModels(catalog) {
  const enabled = catalog?.tools?.image?.enabled !== false;
  const aspectRatios = Object.keys(catalog?.tools?.image?.aspectRatios || {
    '1:1': 61,
    '9:16': 59,
    '3:4': 60,
    '4:3': 62,
    '16:9': 63,
  });
  const aliases = ['nano-banana', 'nano-banana-2', 'nano-banana-pro', 'imagen-3', 'gpt-image-1', 'dall-e-3'];
  const generationControls = {
    prompt: { type: 'string', required: true },
    n: { type: 'integer', default: 1, min: 1, max: 1 },
    response_format: { type: 'enum', options: ['b64_json', 'url'], default: 'b64_json' },
    aspect_ratio: { type: 'enum', options: aspectRatios, default: '1:1' },
    size: {
      type: 'enum',
      options: Object.keys(SIZE_TO_RATIO),
      default: '1024x1024',
      note: 'mapped to closest supported aspect_ratio when aspect_ratio is omitted',
    },
    model: {
      type: 'enum',
      options: ['gemini-image', ...aliases],
      default: 'gemini-image',
      note: 'optional backing Gemini chat model or image alias',
    },
  };
  const editControls = {
    prompt: { type: 'string', required: true },
    image: {
      type: 'images',
      required: true,
      min: 1,
      max: 1,
      formats: ['png', 'jpeg', 'webp'],
      note: 'multipart file upload or base64 data URL (in-memory only; no files stored on proxy)',
    },
    n: { type: 'integer', default: 1, min: 1, max: 1 },
    response_format: { type: 'enum', options: ['b64_json', 'url'], default: 'b64_json' },
    aspect_ratio: { type: 'enum', options: aspectRatios, default: '1:1' },
  };
  const baseEntry = {
    id: 'gemini-image',
    object: 'model',
    owned_by: 'google-gemini-web',
    name: 'Nano Banana / Gemini Image',
    description: 'Gemini Web image tool (Nano Banana / Imagen)',
    aliases,
    aspect_ratios: aspectRatios,
    default: true,
    nsfw: false,
  };

  return {
    object: 'list',
    route: 'web',
    data: enabled ? [{ ...baseEntry, controls: generationControls }] : [],
    generation: {
      route: 'web',
      endpoint: '/v1/images/generations',
      default: 'gemini-image',
      data: enabled ? [{ ...baseEntry, object: 'image_model', controls: generationControls }] : [],
    },
    edit: {
      route: 'web',
      endpoint: '/v1/images/edits',
      default: 'gemini-image',
      data: enabled ? [{ ...baseEntry, object: 'image_edit_model', controls: editControls }] : [],
    },
  };
}

export async function generateImage({ engine, catalog, body = {} }) {
  if (catalog?.tools?.image?.enabled === false) {
    const err = new Error(`Image generation is not enabled for tier "${catalog.tier}".`);
    err.statusCode = 403;
    throw err;
  }

  const prompt = String(body.prompt || '').trim();
  if (!prompt) {
    const err = new Error('Missing required "prompt" field.');
    err.statusCode = 400;
    throw err;
  }

  const isImageAlias = /^(gemini-image|nano-banana.*|imagen.*|gpt-image.*|dall-e.*)$/i.test(String(body.model || '').trim());
  const model = resolveModelRequest(
    catalog,
    body.model && !isImageAlias ? body.model : 'gemini-4-neon',
    body,
  );
  const aspectRatio = aspectRatioFromSize(body.size, body.aspect_ratio);
  const responseFormat = String(body.response_format || 'b64_json').toLowerCase();

  const turn = await generateMediaTurn(engine, {
    model,
    prompt,
    tool: 'image',
    aspectRatio,
    temporaryChat: true,
    timeoutMs: 240000,
  });

  const imageUrls = (turn.mediaUrls || []).filter(
    (u) => !u.includes('.mp4') && !u.includes('video'),
  );
  if (imageUrls.length === 0) {
    throw classifyMediaRefusal(turn.text, 'image');
  }

  const downloaded = await downloadFirstNonBlankImage(engine, imageUrls);
  const data = [
    mediaItem(downloaded.base64, downloaded.mimeType, responseFormat, {
      revised_prompt: turn.text || prompt,
    }),
  ];

  return {
    created: Math.floor(Date.now() / 1000),
    data,
    gemini_web: {
      served_model: turn.servedModelLabel || model?.name || null,
      aspect_ratio: aspectRatio,
    },
  };
}

export async function editImage({ engine, catalog, fields = {}, files = [], body = null }) {
  if (catalog?.tools?.image?.enabled === false) {
    const err = new Error(`Image editing is not enabled for tier "${catalog.tier}".`);
    err.statusCode = 403;
    throw err;
  }

  const params = body || fields;
  const prompt = String(params.prompt || '').trim();
  if (!prompt) {
    const err = new Error('Missing required "prompt" field for image edit.');
    err.statusCode = 400;
    throw err;
  }

  let inputBuffer = files[0]?.buffer || null;
  let inputMime = files[0]?.mimeType || 'image/png';

  if (!inputBuffer && (params.image || params.image_url)) {
    const raw = String(params.image?.url || params.image_url?.url || params.image || params.image_url || '');
    const m = raw.match(/^data:([^;,]+);base64,([\s\S]+)$/i);
    if (m) {
      inputMime = m[1];
      inputBuffer = Buffer.from(m[2].replace(/\s+/g, ''), 'base64');
    } else if (/^[A-Za-z0-9+/=\r\n]+$/.test(raw)) {
      inputBuffer = Buffer.from(raw.replace(/\s+/g, ''), 'base64');
    }
  }

  if (!inputBuffer || inputBuffer.length === 0) {
    const err = new Error('Missing input "image" file or base64 data for image edit.');
    err.statusCode = 400;
    throw err;
  }

  const staged = stageImageBuffer(inputBuffer, inputMime);
  try {
    const isImageAlias = /^(gemini-image|nano-banana.*|imagen.*|gpt-image.*|dall-e.*)$/i.test(String(params.model || '').trim());
    const model = resolveModelRequest(
      catalog,
      params.model && !isImageAlias ? params.model : 'gemini-4-neon',
      params,
    );
    const aspectRatio = aspectRatioFromSize(params.size, params.aspect_ratio);
    const responseFormat = String(params.response_format || 'b64_json').toLowerCase();

    const turn = await generateMediaTurn(engine, {
      model,
      prompt,
      attachments: [staged.filePath],
      tool: 'image',
      aspectRatio,
      temporaryChat: true,
      timeoutMs: 240000,
    });

    const imageUrls = (turn.mediaUrls || []).filter(
      (u) => !u.includes('.mp4') && !u.includes('video'),
    );
    if (imageUrls.length === 0) {
      throw classifyMediaRefusal(turn.text, 'image');
    }

    const downloaded = await downloadFirstNonBlankImage(engine, imageUrls);
    const data = [
      mediaItem(downloaded.base64, downloaded.mimeType, responseFormat, {
        revised_prompt: turn.text || prompt,
      }),
    ];

    return {
      created: Math.floor(Date.now() / 1000),
      data,
    };
  } finally {
    staged.cleanup();
  }
}
