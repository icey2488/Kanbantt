// Output-boundary sanitizing for dashboard errors (review round 1: builder
// error paths and import alerts bypassed redaction). Every error string that
// leaves the code — into a snapshot's source.error, onto stderr, or into the
// import alert — goes through sanitizeError() at that boundary.
//
// Home-directory names are replaced with <USER> wherever they appear in the
// string, not only at its start: Node and git put the resolved path in the
// middle of a message ("ENOENT: no such file or directory, open 'C:\Users\x\..'").

// A path segment ends at a separator, whitespace, a quote, or punctuation that
// error messages wrap paths in.
const SEG = String.raw`[^\\/\s'"\x60:;,()<>|]+`;
const WIN_HOME = new RegExp(String.raw`([A-Za-z]:[\\/]+(?:Users|Documents and Settings)[\\/]+)${SEG}`, 'gi');
const POSIX_HOME = new RegExp(String.raw`(/(?:home|Users)/)${SEG}`, 'g');
// file:// URLs and UNC admin shares carry the same home directory.
const UNC_HOME = new RegExp(String.raw`(\\\\[^\\/\s]+\\[A-Za-z]\$\\Users\\)${SEG}`, 'gi');

export function redactText(s) {
  if (typeof s !== 'string') return s;
  return s
    .replace(UNC_HOME, '$1<USER>')
    .replace(WIN_HOME, '$1<USER>')
    .replace(POSIX_HOME, '$1<USER>');
}

// Kept for the builder's worktree paths and existing callers.
export const redactPath = redactText;

// One line, home paths redacted, bounded length. JSON.parse messages quote an
// excerpt of the input ("... is not valid JSON"); that excerpt is private
// text, so a JSON error is reduced to its position only.
export function sanitizeError(e, max = 200) {
  let msg = typeof e === 'string' ? e : String(e?.message ?? e ?? 'unknown error');
  if (e instanceof SyntaxError || /not valid JSON|Unexpected (?:token|end of JSON|non-whitespace)/i.test(msg)) {
    const pos = msg.match(/position (\d+)/i) || msg.match(/line (\d+) column (\d+)/i);
    msg = pos ? `not valid JSON (at ${pos[0]})` : 'not valid JSON';
  }
  msg = msg.split(/\r?\n/)[0];
  msg = redactText(msg);
  return msg.length > max ? `${msg.slice(0, max - 1)}…` : msg;
}
