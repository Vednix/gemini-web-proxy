import crypto from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { generateMediaTurn, mediaItem } from './imagegen.mjs';
import { resolveModelRequest } from './models.mjs';
import { classifyMediaRefusal } from './refusal.mjs';

/** Gemini's interim Veo reply ("I'm generating your video... check back later"), EN/PT/ES. */
export function isVideoPending(text = '') {
  return /generating your video|creating your video|making your video|check back|come back later|a few minutes|gerar o seu v[ií]deo|gerando (o )?seu v[ií]deo|criando (o )?seu v[ií]deo|volte mais tarde|alguns minutos|generando tu v[ií]deo|unos minutos/i.test(
    String(text || ''),
  );
}

/** Media URLs that are videos (Veo downloads come from contribution.usercontent.google.com). */
export function isVideoUrl(url = '') {
  const u = String(url || '');
  return /\.mp4(\?|$)|video|contribution\.usercontent\.google\.com\/download/i.test(u);
}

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
    // Veo answers first with "generating your video, check back later" and later swaps that reply
    // for the finished <video> inside the saved conversation, so the turn runs in a normal
    // (non-temporary) chat that can be reopened (GEMINI_WEB_VIDEO_TEMP_CHAT=1 restores temporary).
    let turn;
    let timedOut = false;
    try {
      turn = await generateMediaTurn(engine, {
        model,
        prompt,
        attachments,
        tool: 'video',
        aspectRatio,
        temporaryChat: /^(1|on|true|yes)$/i.test(String(process.env.GEMINI_WEB_VIDEO_TEMP_CHAT || '')),
        timeoutMs: 120000,
      });
    } catch (err) {
      // The live tab sometimes never renders Veo's reply ("at full capacity", "generating...")
      // although the saved conversation has it (seen 2026-11-30): reopen it and read the result.
      if (!err?.conversationId || !['gemini_timeout', 'gemini_no_response'].includes(err.errorCode || err.code)) throw err;
      turn = { cid: err.conversationId, text: '', mediaUrls: [] };
      timedOut = true;
    }

    let videoUrls = (turn.mediaUrls || []).filter(isVideoUrl);
    let finalText = turn.text || '';
    if (videoUrls.length === 0 && turn.cid && (timedOut || isVideoPending(finalText))) {
      const waitMs = Number(process.env.GEMINI_WEB_VIDEO_WAIT_MS) > 0 ? Number(process.env.GEMINI_WEB_VIDEO_WAIT_MS) : 600000;
      const waited = await engine.waitForConversationVideo(turn.cid, { timeoutMs: waitMs, isPending: isVideoPending });
      videoUrls = waited.urls || [];
      finalText = waited.text || finalText;
    }
    if (videoUrls.length === 0) {
      throw classifyMediaRefusal(finalText, 'video');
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
