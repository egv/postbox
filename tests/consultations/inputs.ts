export const config = {
  advisors: {
    a: {
      provider: 'codex',
      model: 'opus[1m]',
      reasoningLevel: 'high',
      prompt: 'Inspect proof',
      tags: ['architecture'],
    },
    b: { provider: 'pi', model: 'same-model', reasoningLevel: 'max' },
  },
  advisor: 'a',
  council: ['a', 'b'],
};
