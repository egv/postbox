import { describe, it, expect } from 'vitest';
import { deriveRunTitle } from '../../src/services/crew';

describe('deriveRunTitle (005 / FR-001)', () => {
  const runId = '01ABCDEFGHJKMNPQRSTVWXYZ12';

  it('uses the first non-empty line of the brief', () => {
    expect(deriveRunTitle('Add a title to the run summary\nmore detail here', runId)).toBe(
      'Add a title to the run summary',
    );
  });

  it('skips leading blank lines and trims surrounding whitespace', () => {
    expect(deriveRunTitle('\n\n   Implement FR-001   \nrest', runId)).toBe('Implement FR-001');
  });

  it('truncates a long first line to ~60 chars with an ellipsis', () => {
    const long = 'x'.repeat(100);
    const title = deriveRunTitle(long, runId);
    expect(title.length).toBe(60);
    expect(title.endsWith('…')).toBe(true);
    expect(title).toBe(`${'x'.repeat(59)}…`);
  });

  it('keeps a first line that is exactly the max length intact', () => {
    const exact = 'y'.repeat(60);
    expect(deriveRunTitle(exact, runId)).toBe(exact);
  });

  it('falls back to a short id suffix when the brief is empty', () => {
    expect(deriveRunTitle('', runId)).toBe('run WXYZ12');
  });

  it('falls back to a short id suffix when the brief is only whitespace', () => {
    expect(deriveRunTitle('   \n\t\n  ', runId)).toBe('run WXYZ12');
  });
});
