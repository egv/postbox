/** Navigate by the linked thread ID; sidebar visibility does not affect access. */
export function openCrewMember(nav: { toThread(id: string, options: { split: true }): void }, threadId: string | null): void {
  if (threadId) nav.toThread(threadId, { split: true });
}
