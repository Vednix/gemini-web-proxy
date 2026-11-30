export function classifyMediaRefusal(turnText, mediaKind = 'image') {
  const msg = String(turnText || '').trim();
  const label = mediaKind === 'video' ? 'video' : 'image';

  // Capacity, not quota or policy: "I'm experiencing unusually high traffic right now generating
  // videos and am at full capacity. Please try again later." (seen live 2026-11-30).
  if (/full capacity|unusually high traffic|high demand|muita demanda|capacidade m[aá]xima|alto tr[aá]fego/i.test(msg)) {
    const err = new Error(
      `Gemini ${label} generation is at full capacity right now; retry later.${msg ? ` Gemini response: ${msg.slice(0, 400)}` : ''}`,
    );
    err.statusCode = 503;
    err.errorType = 'server_error';
    err.errorCode = 'gemini_capacity';
    err.geminiMessage = msg;
    return err;
  }

  if (/reached your limit|usage limit|quota|try again later|too many requests|atingiu o limite|limite de uso/i.test(msg)) {
    const err = new Error(
      `Gemini ${label} generation quota reached.${msg ? ` Gemini response: ${msg.slice(0, 400)}` : ''}`,
    );
    err.statusCode = 429;
    err.errorType = 'rate_limit_error';
    err.errorCode = 'usage_limit_exceeded';
    err.geminiMessage = msg;
    return err;
  }

  // Gemini's own transient error banners (no policy decision involved): retryable.
  if (/something went wrong|having a hard time fulfilling|encountered an error doing|encountering an error/i.test(msg)) {
    const err = new Error(`Gemini failed to generate the ${label} (transient Gemini error); retry later. Gemini response: ${msg.slice(0, 400)}`);
    err.statusCode = 503;
    err.errorType = 'server_error';
    err.errorCode = 'gemini_error';
    err.geminiMessage = msg;
    return err;
  }

  if (
    /cannot (generate|create|produce|fulfill|depict)|can't (generate|create|produce|help with|depict)|unable to (generate|create|produce)|against .*polic|safety guidelines|content policy|\bnsfw\b|sexually explicit|inappropriate|violat(es|ing)|não posso (gerar|criar|produzir)|diretrizes de segurança/i.test(
      msg,
    )
  ) {
    const err = new Error(
      `Gemini refused ${label} generation due to content safety policy.${msg ? ` Reason: ${msg.slice(0, 400)}` : ''}`,
    );
    err.statusCode = 400;
    err.errorType = `${label}_generation_user_error`;
    err.errorCode = 'content_policy_violation';
    err.geminiMessage = msg;
    return err;
  }

  const err = new Error(
    `Gemini returned no ${label} assets.${msg ? ` Model response: ${msg.slice(0, 400)}` : ''}`,
  );
  err.statusCode = 422;
  err.errorType = 'invalid_request_error';
  err.errorCode = 'no_media_generated';
  err.geminiMessage = msg || `Model returned no ${label} assets.`;
  return err;
}
