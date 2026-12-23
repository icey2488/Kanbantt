/**
 * Reports a user's local edit exactly when it changed the card store (KBT-TS1-S2/S3).
 *
 * `trackLocalEdits(readStore, report)` returns a wrapper for the app's local write
 * handlers. A wrapped handler runs as before; if the store's contents differ afterwards,
 * `report` is called in the same synchronous turn, also when the handler threw after a
 * first part had succeeded. Changes from Drive sync never run inside a handler, so they
 * are never reported.
 *
 * It compares contents (`store.snapshot()`), not the reference from `getSnapshot()`: that
 * one is also new after a write of the same values (a column recoloured to its own
 * colour), and stays the same when a change reached memory but could not be saved.
 */
export function trackLocalEdits(readStore, report) {
  const contents = () => JSON.stringify(readStore());
  return (handler) => (...args) => {
    const before = contents();
    try {
      return handler(...args);
    } finally {
      if (contents() !== before) report();
    }
  };
}
