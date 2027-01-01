import { statSync } from "node:fs";

/**
 * Opens a socket file that only the user running the assistant can open.
 * `open` must create the file at `path` before it returns. Throws, after
 * calling `close`, when other users could open the file.
 */
export function openPrivately<T>(
  path: string,
  open: () => T,
  close: (listener: T) => void,
): T {
  // Set before the file exists, so it is never open to others, even briefly.
  const previousUmask = process.umask(0o177);
  let listener: T;
  try {
    listener = open();
  } finally {
    process.umask(previousUmask);
  }
  // No file means that opening failed, which the listener reports itself.
  const file = statSync(path, { throwIfNoEntry: false });
  if (file && (file.mode & 0o077) !== 0) {
    close(listener);
    throw new Error(
      `The assistant's socket file ${path} can be opened by other users of this computer.`,
    );
  }
  return listener;
}
