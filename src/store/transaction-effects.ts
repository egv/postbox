/** FIFO effects belong to the outermost successful commit, including savepoints. */
export class TransactionEffects {
  private readonly frames: number[] = [];
  private readonly callbacks: Array<() => void> = [];
  private dispatching = false;

  begin(): void {
    this.frames.push(this.callbacks.length);
  }
  rollback(): void {
    this.callbacks.length = this.frames.pop()!;
  }
  commit(): void {
    this.frames.pop();
    this.flush();
  }
  afterCommit(callback: () => void): void {
    this.callbacks.push(callback);
    this.flush();
  }

  private flush(): void {
    if (this.frames.length || this.dispatching) return;
    this.dispatching = true;
    try {
      while (this.callbacks.length) {
        try {
          this.callbacks.shift()!();
        } catch {
          /* An observer cannot roll back or misreport a committed operation. */
        }
      }
    } finally {
      this.dispatching = false;
    }
  }
}
