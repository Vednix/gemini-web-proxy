import crypto from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveModelRequest } from './models.mjs';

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

export async function generateVideo({ engine, catalog, mediaStore, body = {}, originBaseUrl = '' }) {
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
  const model = resolveModelRequest(
    catalog,
    body.model && body.model !== 'gemini-video' ? body.model : 'gemini-4-neon-medium',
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
      throw new Error(
        `Gemini returned no video assets.${turn.text ? ` Model message: ${turn.text.slice(0, 300)}` : ''}`,
      );
    }

    const data = [];
    for (const url of videoUrls) {
      const media = await engine.fetchMediaBase64(url);
      const buffer = Buffer.from(media.base64, 'base64');
      const mime = media.mimeType?.includes('video') ? media.mimeType : 'video/mp4';
      const saved = mediaStore.saveBuffer(buffer, mime, 'vid');
      const localUrl = originBaseUrl ? `${originBaseUrl}/v1/media/${saved.id}` : `/v1/media/${saved.id}`;
      const item = {
        url: localUrl,
        mime_type: saved.mimeType,
      };
      if (body.response_format === 'b64_json') {
        item.b64_json = media.base64;
      }
      data.push(item);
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
