import crypto from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mediaItem } from './imagegen.mjs';
import { resolveModelRequest } from './models.mjs';
import { classifyMediaRefusal } from './refusal.mjs';

export function listVideoModels(catalog) {
  const enabled = catalog?.tools?.video?.enabled === true;
  return {
    object: 'list',
    data: enabled
      ? [
          {
            id: 'gemini-video',
            object: 'model',
            owned_by: 'google-gemini-web',
            aspect_ratios: Object.keys(catalog?.tools?.video?.aspectRatios || {
              '16:9': 16,
              '9:16': 17,
            }),
          },
        ]
      : [],
  };
}

export async function generateVideo({ engine, catalog, body = {} }) {
  if (catalog?.tools?.video?.enabled === false) {
    const err = new Error(`Video generation is not enabled for tier "${catalog.tier}".`);
    err.statusCode = 403;
    throw err;
  }

  const prompt = String(body.prompt || '').trim();
  if (!prompt) {
    const err = new Error('Missing required "prompt" field for video generation.');
    err.statusCode = 400;
    throw err;
  }

  const ratioRaw = String(body.aspect_ratio || '16:9').trim();
  const aspectRatio = ratioRaw === '9:16' ? '9:16' : '16:9';
  const isVideoAlias = /^(gemini-video|veo.*)$/i.test(String(body.model || '').trim());
  const model = resolveModelRequest(
    catalog,
    // Hydrogen, not Neon: on 2026-11-30 Neon stalled for automated sessions and the only Veo
    // attempt under Neon timed out after 420s. GEMINI_WEB_VIDEO_CHAT_MODEL overrides it.
    body.model && !isVideoAlias ? body.model : process.env.GEMINI_WEB_VIDEO_CHAT_MODEL || 'gemini-4-hydrogen',
    body,
  );

  let cleanupStage = () => {};
  const attachments = [];
  const rawImg = String(body.image?.url || body.image_url?.url || body.image || body.image_url || '');
  if (rawImg) {
    const m = rawImg.match(/^data:([^;,]+);base64,([\s\S]+)$/i);
    if (m) {
      const stageDir = path.join(os.tmpdir(), `gemini-web-vid-${crypto.randomUUID()}`);
      mkdirSync(stageDir, { recursive: true });
      const filePath = path.join(stageDir, 'reference.png');
      writeFileSync(filePath, Buffer.from(m[2].replace(/\s+/g, ''), 'base64'));
      attachments.push(filePath);
      cleanupStage = () => {
        try {
          rmSync(stageDir, { recursive: true, force: true });
        } catch {}
      };
    }
  }

  try {
    const turn = await engine.generateTurn({
      model,
      prompt,
      attachments,
      tool: 'video',
      aspectRatio,
      temporaryChat: true,
      timeoutMs: 420000,
    });

    const videoUrls = turn.mediaUrls || [];
    if (videoUrls.length === 0) {
      throw classifyMediaRefusal(turn.text, 'video');
    }

    // Kept in memory only: the proxy writes no media files (see mediaItem in imagegen.mjs).
    const responseFormat = String(body.response_format || 'b64_json').toLowerCase();
    const data = [];
    for (const url of videoUrls) {
      const media = await engine.fetchMediaBase64(url);
      const mime = media.mimeType?.includes('video') ? media.mimeType : 'video/mp4';
      data.push(mediaItem(media.base64, mime, responseFormat));
    }

    return {
      created: Math.floor(Date.now() / 1000),
      data,
      gemini_web: {
        served_model: turn.servedModelLabel || model?.name || null,
        aspect_ratio: aspectRatio,
      },
    };
  } finally {
    cleanupStage();
  }
}
