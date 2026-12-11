// Recording helpers shared by the Example Hosts whose scenarios are kept as
// Trace Cases under corpus/examples: a Clock the scenario moves by hand, and
// a Trace sink that places Stubs and comments.

/** A clock that moves only when told to, firing due deadlines. */
export class ManualClock {
  private deadlines: { at: bigint; fire: () => void }[] = [];
  constructor(public now: bigint) {}
  readonly read = () => this.now;
  readonly setDeadline = (at: bigint, fire: () => void) => {
    const entry = { at, fire };
    this.deadlines.push(entry);
    return () => {
      this.deadlines = this.deadlines.filter(d => d !== entry);
    };
  };
  advance(ns: bigint) {
    this.now += ns;
    const due = this.deadlines
      .filter(d => d.at <= this.now)
      .sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
    this.deadlines = this.deadlines.filter(d => d.at > this.now);
    for (const d of due) {
      d.fire();
    }
  }
}

// The Inputs a Pump drains. The Core writes them as it drains them, and a
// replaying runner writes its Stubs as it reads them, so Stubs go first.
const queued = new Set([
  'deliver',
  'request',
  'broadcast',
  'decide',
  'decide-broadcast',
  'call-value',
  'set-parent',
  'dispose',
  'stop',
  'cancel-run',
  'rewind-run',
  'cancel-delivery',
  'revoke',
  'answer',
  'fail',
  'settle',
]);

/**
 * A live Host has no Stubs, so the recorder writes what each immediate Host
 * function returned as `stub` lines ahead of the Pump that made the calls.
 * The Trace then replays on a corpus runner (spec chapter 11, Stubs).
 */
export class Recorder {
  readonly lines: string[] = [];
  stubs: string[] = [];
  private pumpAt = 0;

  readonly trace = (line: string) => {
    if (line.startsWith('> pump ')) {
      this.pumpAt = this.lines.length;
    }
    this.lines.push(line);
  };

  pumped() {
    if (!this.stubs.length) {
      return;
    }
    let at = this.pumpAt;
    while (at > 0) {
      const line = this.lines[at - 1]!;
      if (!line.startsWith('> ') || !queued.has(line.slice(2).split(' ')[0]!)) {
        break;
      }
      at--;
    }
    this.lines.splice(at, 0, ...this.stubs);
    this.stubs = [];
  }

  comment(note: string) {
    if (this.lines.length) {
      this.lines.push('');
    }
    let line = '#';
    for (const word of note.split(/\s+/)) {
      if (line.length + 1 + word.length > 76) {
        this.lines.push(line);
        line = '#';
      }
      line += ` ${word}`;
    }
    this.lines.push(line);
  }
}
