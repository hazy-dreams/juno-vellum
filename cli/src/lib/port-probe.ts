import { Socket, type SocketConnectOpts } from "node:net";

const PROBE_TIMEOUT_MS = 750;

export function probePort(port: number, host = "127.0.0.1"): Promise<boolean> {
  return probe({ port, host });
}

/**
 * Whether a process may be listening on the socket file at `path`: only a
 * missing file, or one nobody answers, proves that none is.
 */
export function probeSocketFile(path: string): Promise<boolean> {
  return probe(
    { path },
    (code) => code !== "ENOENT" && code !== "ECONNREFUSED",
  );
}

function probe(
  target: SocketConnectOpts,
  onFailure: (code?: string) => boolean = () => false,
): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = new Socket();
    socket.setTimeout(PROBE_TIMEOUT_MS);
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("timeout", () => {
      socket.destroy();
      resolve(onFailure());
    });
    socket.once("error", (err: NodeJS.ErrnoException) => {
      socket.destroy();
      resolve(onFailure(err.code));
    });
    socket.connect(target);
  });
}
