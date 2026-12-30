import { afterEach, describe, expect, mock, test } from "bun:test";

import { initSigningKey } from "../auth/token-service.js";
import type { GatewayConfig } from "../config.js";

initSigningKey(Buffer.from("test-signing-key-at-least-32-bytes-long"));

type FetchFn = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;
let fetchMock: ReturnType<typeof mock<FetchFn>> = mock(
  async () => new Response(),
);

mock.module("../fetch.js", () => ({
  fetchImpl: (...args: Parameters<FetchFn>) => fetchMock(...args),
}));

const {
  _getImportJobsForTests,
  _resetImportJobsForTests,
  createMigrationImportProxyHandler,
  createMigrationImportStatusProxyHandler,
} = await import("../http/routes/migration-proxy.js");

const config = {
  assistantRuntimeBaseUrl: "http://localhost:7821",
} as GatewayConfig;

async function importAndWait(upstream: Response) {
  fetchMock = mock(async () => upstream);
  const bodyText = JSON.stringify({ path: ".restore-staging/backup.vbundle" });
  const accepted = await createMigrationImportProxyHandler(config)(
    new Request("http://localhost:7830/v1/migrations/import", {
      method: "POST",
      headers: {
        authorization: "Bearer caller-token",
        "content-type": "application/json",
      },
      body: bodyText,
    }),
  );
  expect(accepted.status).toBe(202);
  const { job_id: jobId } = (await accepted.json()) as { job_id: string };

  while (!_getImportJobsForTests().get(jobId)?.completedAt) {
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  const status = await createMigrationImportStatusProxyHandler(config)(
    new Request(`http://localhost:7830/v1/migrations/import/${jobId}/status`),
    jobId,
  );
  return { bodyText, status: await status.json() };
}

afterEach(() => {
  _resetImportJobsForTests();
});

describe("staged-path import proxy", () => {
  test("forwards the body to the assistant and reports completion", async () => {
    const { bodyText, status } = await importAndWait(
      Response.json({ success: true }),
    );

    const [url, init] = fetchMock.mock.calls[0]!;
    expect(String(url)).toBe("http://localhost:7821/v1/migrations/import");
    expect(init?.body).toBe(bodyText);
    expect(new Headers(init?.headers).get("authorization")).toMatch(
      /^Bearer ey/,
    );
    expect(status).toMatchObject({
      status: "complete",
      result: { success: true },
    });
  });

  test("a rejected import is reported as failed with the assistant's message", async () => {
    const { status } = await importAndWait(
      Response.json({ message: "Staged file not found" }, { status: 400 }),
    );
    expect(status).toMatchObject({
      status: "failed",
      error: "Staged file not found",
    });
  });
});
