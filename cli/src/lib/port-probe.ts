import { Socket, type SocketConnectOpts } from "node:net";

const PROBE_TIMEOUT_MS = 750;

export function probePort(port: number, host = "127.0.0.1"): Promise<boolean> {
  return probe({ port, host });
}

/** Whether a process is listening on the socket file at `path`. */
export function probeSocketFile(path: string): Promise<boolean> {
  return probe({ path });
}

function probe(target: SocketConnectOpts): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = new Socket();
    socket.setTimeout(PROBE_TIMEOUT_MS);
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("timeout", () => {
      socket.destroy();
      resolve(false);
    });
    socket.once("error", () => {
      socket.destroy();
      resolve(false);
    });
    socket.connect(target);
  });
}
