// Shared core: the source is core/echo-gate.js; bin/sync-shared copies it into mods/chat/core/. Edit it here.
//
// Decides which microphone pieces reach the voice service while the agent's own voice plays.
// A caller without echo cancellation hears its own speaker, so it cannot send the mic freely
// during playback. It sends a piece when the mic is clearly louder than the echo expected from
// what is playing, and keeps the mic open until the person has stopped.

const FLOOR = 1200;   // never open below this level (RMS of 16-bit samples)
const MARGIN = 2.5;   // open when the mic is this many times the expected echo
const CLOSE_AFTER = 8; // pieces (100 ms each) of quiet before the mic closes again
const MAX_RATIO = 1.5; // cap on the learned echo share
const OPEN_AFTER = 2;  // consecutive loud pieces before the mic opens

export class EchoGate {
  constructor() {
    this.ratio = 0.6;  // how much of the played level comes back through the mic
    this.loud = 0;
    this.quiet = 0;
    this.open = false;
  }

  // mic: RMS of this piece. played: RMS of the agent's voice playing now, or 0 when silent.
  // played is null when nothing is playing. A pause inside a reply is 0, which counts as playing.
  // Returns true when the piece should be sent as heard, false when it should be sent as silence.
  // The first loud piece is sent as silence, so talk-over starts about 100 ms late.
  pass(mic, played) {
    if (played == null) {
      this.loud = 0;
      this.open = false;
      this.quiet = 0;
      return true;
    }
    const need = Math.max(FLOOR, MARGIN * this.ratio * played);
    if (mic > need) {
      this.loud += 1;
      this.quiet = 0;
      if (this.loud >= OPEN_AFTER) this.open = true;
    } else {
      this.loud = 0;
      this.quiet += 1;
      if (this.quiet >= CLOSE_AFTER) this.open = false;
      // quiet pieces teach how much echo to expect (rising slowly, falling faster)
      if (!this.open && played >= FLOOR) {
        const r = Math.min(MAX_RATIO, mic / played);
        this.ratio += (r - this.ratio) * (r > this.ratio ? 0.05 : 0.2);
      }
    }
    return this.open;
  }
}
