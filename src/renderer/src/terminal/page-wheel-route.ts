type Screen = "normal" | "alternate";

/**
 * Whether the wheel over a view's full-screen program becomes PageUp/PageDown (Codex's transcript,
 * which takes no mouse reports). Only the main process can tell which program is in front, so the
 * answer comes from a probe, and keys are typed only on a "yes" given while the view is shown and
 * still showing the same screen. Hiding the view, a new connection, the screen switching between
 * normal and alternate, or a failed probe drop the answer; until a probe answers again the wheel
 * gets the view's default handling, which types nothing. Inside tmux the outer screen stays
 * alternate when the pane's program exits, so a "yes" from before the view was hidden could page a
 * shell: it is never reused.
 */
export class PageWheelRoute {
  private answer: boolean | undefined;
  private screen: Screen | undefined;
  /** Moves on when the answer stops applying, so a probe asked before then is ignored. */
  private generation = 0;
  /** The generation of the probe out now. */
  private asking: number | undefined;

  get pages(): boolean {
    return this.answer === true;
  }

  /** The answer no longer applies; probes already out are ignored. */
  expire(): void {
    this.answer = undefined;
    this.generation += 1;
  }

  /** The buffer the view shows now. True when that drops the answer: ask again. */
  observe(screen: Screen): boolean {
    if (this.screen === screen) return false;
    const seen = this.screen !== undefined;
    this.screen = screen;
    if (!seen) return false;
    this.expire();
    return true;
  }

  /** Asks `probe`, unless a probe about what is shown now is already out. */
  ask(probe: () => Promise<boolean>): void {
    if (this.asking === this.generation) return;
    const generation = this.generation;
    this.asking = generation;
    void probe()
      .then(
        (pages) => {
          if (generation === this.generation) this.answer = pages;
        },
        // A failed probe cannot vouch for the program in front.
        () => {
          if (generation === this.generation) this.answer = undefined;
        },
      )
      .finally(() => {
        if (this.asking === generation) this.asking = undefined;
      });
  }
}
