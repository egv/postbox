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

  it('truncates a very long first line to the max with an ellipsis', () => {
    const long = 'x'.repeat(300);
    const title = deriveRunTitle(long, runId);
    expect(title.length).toBe(160);
    expect(title.endsWith('…')).toBe(true);
    expect(title).toBe(`${'x'.repeat(159)}…`);
  });

  it('keeps a first line that is exactly the max length intact', () => {
    const exact = 'y'.repeat(160);
    expect(deriveRunTitle(exact, runId)).toBe(exact);
  });

  it('keeps a typical one-line brief intact (no premature clipping)', () => {
    const brief =
      'Backfill the missing Spec Kit artifacts for the already-shipped features 004-006';
    expect(deriveRunTitle(brief, runId)).toBe(brief);
  });

  it('falls back to a short id suffix when the brief is empty', () => {
    expect(deriveRunTitle('', runId)).toBe('run WXYZ12');
  });

  it('falls back to a short id suffix when the brief is only whitespace', () => {
    expect(deriveRunTitle('   \n\t\n  ', runId)).toBe('run WXYZ12');
  });
});
