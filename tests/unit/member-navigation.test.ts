import { expect, it, vi } from 'vitest';
import { openCrewMember } from '../../bb-plugin-postbox/member-navigation';

it('opens a hidden linked member by direct thread id', () => {
  const nav = { toThread: vi.fn() };
  const member = { bbThreadId: 'hidden-member', visibility: 'hidden' };
  openCrewMember(nav, member.bbThreadId);
  expect(nav.toThread).toHaveBeenCalledWith('hidden-member', { split: true });
  openCrewMember(nav, null);
  expect(nav.toThread).toHaveBeenCalledTimes(1);
});
