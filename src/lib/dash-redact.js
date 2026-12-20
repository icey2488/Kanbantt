// Output-boundary sanitizing for dashboard errors (review round 1: builder
// error paths and import alerts bypassed redaction). Every error string that
// leaves the code — into a snapshot's source.error, onto stderr, or into the
// import alert — goes through sanitizeError() at that boundary.
//
// Home-directory names are replaced with <USER> wherever they appear in the
// string, not only at its start: Node and git put the resolved path in the
// middle of a message ("ENOENT: no such file or directory, open 'C:\Users\x\..'").
//
// Shapes covered (review round 2 added the last four):
//   X:\Users\<name>, X:/Users/<name>, file:///X:/Users/<name>
//   /home/<name>, /Users/<name>, /users/<name> (macOS paths are case-insensitive)
//   \\host\C$\Users\<name>, \\host\Users\<name>, //host/C$/Users/<name>, //host/Users/<name>
//   a user name that contains spaces ("C:\Users\Sample Person\x"), quoted or not.

// The user-name segment runs to the next path separator or line break. Every
// other character is part of it, including spaces, commas, apostrophes,
// parentheses and semicolons, which account folder names can contain
// (review round 3: a name with a comma kept the text after the comma). So a
// path with no separator after the name redacts to the end of the line, and
// a closing quote may go with it: over-redaction is the safe direction. One
// exception keeps a second Windows path on the same line visible to its own
// rule: the segment stops before the start of another drive path ("C:\" or
// "C:/"; a Windows folder name cannot contain a colon). A second POSIX or UNC
// path starts with a separator, so the segment already stops there.
const SEG = String.raw`(?:(?![A-Za-z]:[\\/])[^\\/\r\n])+`;
const WIN_HOME = new RegExp(String.raw`([A-Za-z]:[\\/]+(?:Users|Documents and Settings)[\\/]+)${SEG}`, 'gi');
const POSIX_HOME = new RegExp(String.raw`(/(?:home|Users)/)${SEG}`, 'gi');
// UNC shares, either slash style, with or without an admin share (C$).
const UNC_HOME = new RegExp(String.raw`((?:\\\\|//)[^\\/\s]+[\\/]+(?:[A-Za-z]\$[\\/]+)?(?:Users|home)[\\/]+)${SEG}`, 'gi');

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
// text, so a JSON error is reduced to its position only. A line ends at LF,
// CR (bare carriage returns too: a terminal would otherwise overprint the
// line) and the Unicode line and paragraph separators.
export function sanitizeError(e, max = 200) {
  let msg;
  try {
    msg = typeof e === 'string' ? e : String(e?.message ?? e ?? 'unknown error');
  } catch {
    msg = 'unknown error';
  }
  if (e instanceof SyntaxError || /not valid JSON|Unexpected (?:token|end of JSON|non-whitespace)/i.test(msg)) {
    const pos = msg.match(/position (\d+)/i) || msg.match(/line (\d+) column (\d+)/i);
    msg = pos ? `not valid JSON (at ${pos[0]})` : 'not valid JSON';
  }
  msg = msg.split(/\r\n|[\r\n\u2028\u2029]/)[0];
  msg = redactText(msg);
  return msg.length > max ? `${msg.slice(0, max - 1)}…` : msg;
}
