import assert from 'node:assert/strict';
import test from 'node:test';
import {
  openCodeModel,
  parseAccountModels,
  resolveModelRequest,
  toOpenAIModelObject,
} from '../src/lib/models.mjs';
import { configDrift, describeDrift, filterModels } from '../src/lib/model-filter.mjs';

function makeMockOtAQ7b({ unlockCarbon = false } = {}) {
  const otAQ7b = new Array(25).fill(null);
  otAQ7b[15] = [
    ['8c46e95b1a07cecc', 'Auto', 'Adapts to your needs', [1, 2], [['1bc6b5d98741cd3d']]],
    ['56fdd199312815e2', '4 Hydrogen', '4 Hydrogen', [1, 2]],
    ['e6fa609c3fa255c0', 'Neon', '4 Neon', [1, 2]],
    ['95a4c0abcba24364', 'Carbon', '4 Carbon', [1, 2], [['9d8ca3786ebdfbea']]],
  ];
  otAQ7b[19] = [
    [1, 'Sources'],
    [14, 'Image'],
    [11, 'Video'],
    [21, 'Music'],
  ];
  const thinkingList = [
    [1, 'Low', 'Fast and efficient', false],
    [4, 'Medium', 'Balanced depth', false],
    [2, 'High', 'Extra thorough', false],
  ];
  otAQ7b[24] = [
    unlockCarbon ? 'ultra_policy' : 'neon_pro_policy',
    [
      [['', 6, false, null, 'Auto', 'Adapts to your needs', null], null, 1],
      [['', 1, false, null, '4 Hydrogen', '4 Hydrogen', '4 Hydrogen'], thinkingList, 2],
      [['', 3, false, null, 'Neon', '4 Neon', null], thinkingList, 2],
      ...(unlockCarbon
        ? [[['', 8, false, null, 'Carbon', '4 Carbon', null], thinkingList, 2]]
        : []),
    ],
  ];
  return otAQ7b;
}

test('parseAccountModels unlocks Hydrogen + Neon with Low/Medium/High and locks Carbon on AI Pro', () => {
  const catalog = parseAccountModels(makeMockOtAQ7b({ unlockCarbon: false }), ['pro']);
  assert.equal(catalog.tier, 'Google AI Pro');
  assert.equal(catalog.tools.image.enabled, true);
  assert.equal(catalog.tools.video.enabled, true);
  assert.equal(catalog.tools.music.enabled, true);

  const unlockedIds = catalog.models.filter((m) => m.unlocked).map((m) => m.id);
  assert.deepEqual(unlockedIds, [
    'gemini-4-auto',
    'gemini-4-hydrogen-low',
    'gemini-4-hydrogen-medium',
    'gemini-4-hydrogen-high',
    'gemini-4-neon-low',
    'gemini-4-neon-medium',
    'gemini-4-neon-high',
  ]);

  const carbonLocked = catalog.models.filter((m) => m.id.startsWith('gemini-4-carbon'));
  assert.equal(carbonLocked.length, 3);
  assert.ok(carbonLocked.every((m) => m.unlocked === false));

  assert.throws(
    () => resolveModelRequest(catalog, 'gemini-4-carbon-high'),
    /locked/i,
  );
});

test('parseAccountModels unlocks Carbon on Ultra and resolves reasoning_effort', () => {
  const catalog = parseAccountModels(makeMockOtAQ7b({ unlockCarbon: true }), ['ultra']);
  assert.equal(catalog.tier, 'Google AI Ultra');

  const resolved = resolveModelRequest(catalog, 'gemini-4-neon', { reasoning_effort: 'high' });
  assert.equal(resolved.id, 'gemini-4-neon-high');
  assert.equal(resolved.thinkingCode, 2);
  assert.equal(resolved.modelNumber, 3);

  const byAlias = resolveModelRequest(catalog, 'gemini-web/4-hydrogen-low');
  assert.equal(byAlias.id, 'gemini-4-hydrogen-low');
  assert.equal(byAlias.thinkingCode, 1);

  const oc = openCodeModel(resolved);
  assert.equal(oc.reasoning, true);
  assert.equal(oc.tool_call, true);
  assert.deepEqual(oc.modalities.input, ['text', 'image', 'pdf']);

  const oai = toOpenAIModelObject(resolved);
  assert.equal(oai.object, 'model');
  assert.equal(oai.gemini_web.thinking_code, 2);
});

test('model-filter detects drift and filters selected subsets', () => {
  const catalog = parseAccountModels(makeMockOtAQ7b(), []);
  const subset = filterModels(catalog.models, 'gemini-4-neon-high,gemini-4-hydrogen-medium');
  assert.deepEqual(
    subset.map((m) => m.id),
    ['gemini-4-hydrogen-medium', 'gemini-4-neon-high'],
  );

  const drift = configDrift(catalog, {
    provider: { 'gemini-web': { models: { 'gemini-4-auto': {} } } },
  });
  assert.equal(drift.changed, true);
  assert.ok(describeDrift(drift).includes('available'));
});
