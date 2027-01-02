/**
 * Cold-boot landing: with nothing selected, the loader opens the main chat,
 * whose id it asks the assistant for. The list query is stubbed permanently
 * pending so a landing that waited on it would time out.
 *
 * The last blocks cover what the loader does to the URL once it holds a key:
 * a URL that already names the resolved key is left alone, segments and all,
 * so the app viewer sub-route survives a reload, a URL naming a draft the
 * first send re-keyed is redirected onto the row that send created, and a new
 * chat started while an app is kept beside it names that app in the URL it
 * lands on.
 */

import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";

import { client as daemonClient } from "@/generated/daemon/client.gen";
import { stubViewportAxes } from "@/hooks/viewport-axes.test-helper";
import {
  readStoredDraftReplacements,
  useConversationStore,
} from "@/stores/conversation-store";
import { useViewerStore } from "@/stores/viewer-store";
import {
  SAMPLE_APP,
  showOpenAppRoute,
  showPath,
} from "@/stores/open-app.test-helper";
import { rawConversation } from "@/utils/conversation-list.test-helper";
import { routes } from "@/utils/routes";

const ASSISTANT_ID = "asst-1";

/* The daemon gate the list queries honor; the landing lookups share it. */
let podIsServing = true;
let orgIsReady = true;
mock.module("@/assistant/operational-status", () => ({
  useAssistantIsServing: () => podIsServing,
}));
mock.module("@/hooks/use-is-org-ready", () => ({
  useIsOrgReady: () => orgIsReady,
}));

/* The drained foreground list never resolves in these tests; the gate is
   the real one, composed over the two stubs above. */
const realQueries = await import("@/hooks/conversation-queries");
mock.module("@/hooks/conversation-queries", () => ({
  ...realQueries,
  useConversationListQuery: () => ({
    conversations: [],
    isLoading: true,
    isPending: true,
    isError: false,
    error: null,
    hasData: false,
    hasMore: false,
    refetch: () => {},
  }),
}));

/* A completed page fetch posts to the telemetry ingest, which has no
   listener here. */
mock.module("@/lib/telemetry/client-perf", () => ({
  emitClientPerfEvent: () => {},
  setClientPerfBootId: () => {},
  __resetClientPerfForTests: () => {},
}));

mock.module("@/domains/chat/hooks/use-conversation-history", () => ({
  useConversationHistory: () => ({ pagination: {} }),
}));

const navigateMock = mock((_to: string, _opts?: unknown) => Promise.resolve());
const realReactRouter = await import("react-router");
mock.module("react-router", () => ({
  ...realReactRouter,
  useNavigate: () => navigateMock,
}));

const realDesignLibrary = await import("@vellumai/design-library");
mock.module("@vellumai/design-library", () => ({
  ...realDesignLibrary,
  toast: { error: () => {} },
}));

mock.module("@/lib/sentry/capture-error", () => ({
  captureError: () => {},
}));

const { useConversationLoader } =
  await import("@/domains/chat/hooks/use-conversation-loader");

/** Requests the loader made, by URL, so a test can assert what it asked. */
let requests: string[] = [];
/** The main chat's id; `null` plays an assistant that predates it. */
let mainChatId: string | null = null;
/** How many upcoming requests answer 503 before the stub recovers. */
let failNextRequests = 0;

function stubDaemon() {
  daemonClient.get = mock(
    async (options: { url: string; path?: Record<string, string> }) => {
      requests.push(options.url);
      const respond = (status: number, data: unknown) => ({
        data,
        error: data ? null : { message: "failed" },
        response: new Response(null, { status }),
      });
      if (failNextRequests > 0) {
        failNextRequests -= 1;
        return respond(503, null);
      }
      if (
        options.url.endsWith("/conversations/{id}") &&
        options.path?.id === "main"
      ) {
        return mainChatId
          ? respond(200, { conversation: rawConversation({ id: mainChatId }) })
          : respond(404, null);
      }
      throw new Error(`unexpected request ${options.url}`);
    },
  ) as typeof daemonClient.get;
}

const originalGet = daemonClient.get;

function renderColdBoot(
  queryClient: QueryClient,
  urlConversationId: string | null = null,
) {
  return renderHook(
    () =>
      useConversationLoader({
        assistantId: ASSISTANT_ID,
        assistantStateKind: "active",
        activeConversationId: null,
        urlConversationId,
        activeConversation: undefined,
        refreshEpoch: 0,
        reachabilityReadyEpoch: 0,
      }),
    {
      wrapper: ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={queryClient}>
          {children}
        </QueryClientProvider>
      ),
    },
  );
}

async function landedOn(): Promise<string> {
  await waitFor(() => {
    expect(navigateMock).toHaveBeenCalled();
  });
  return (navigateMock.mock.calls[0] as unknown as [string])[0];
}

beforeEach(() => {
  requests = [];
  mainChatId = "main-chat";
  failNextRequests = 0;
  podIsServing = true;
  orgIsReady = true;
  navigateMock.mockClear();
  useConversationStore.setState({
    activeConversationId: null,
    draftReplacements: new Map(),
  });
  localStorage.clear();
  sessionStorage.clear();
  stubDaemon();
});

afterEach(() => {
  cleanup();
  daemonClient.get = originalGet;
});

describe("useConversationLoader cold-boot landing", () => {
  test("opens the main chat from one read, without the list", async () => {
    renderColdBoot(new QueryClient());

    expect(await landedOn()).toBe(routes.conversation("main-chat"));
    expect(requests).toEqual([
      "/v1/assistants/{assistant_id}/conversations/{id}",
    ]);
    expect(useConversationStore.getState().activeConversationId).toBe(
      "main-chat",
    );
  });

  test("retries a transient failure", async () => {
    failNextRequests = 1;
    renderColdBoot(
      new QueryClient({
        defaultOptions: { queries: { retry: 2, retryDelay: 0 } },
      }),
    );

    expect(await landedOn()).toBe(routes.conversation("main-chat"));
    expect(requests).toHaveLength(2);
  });

  test("waits while the assistant isn't serving, then opens it", async () => {
    podIsServing = false;

    const { rerender } = renderColdBoot(new QueryClient());
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(requests).toEqual([]);
    expect(navigateMock).not.toHaveBeenCalled();

    podIsServing = true;
    rerender();

    expect(await landedOn()).toBe(routes.conversation("main-chat"));
  });

  test("keeps a conversation that was opened while it was asking", async () => {
    renderColdBoot(new QueryClient());
    useConversationStore.getState().setActiveConversationId("deep-link");
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(navigateMock).not.toHaveBeenCalled();
    expect(useConversationStore.getState().activeConversationId).toBe(
      "deep-link",
    );
  });

  test("starts a new chat on an assistant without a main chat", async () => {
    mainChatId = null;

    renderColdBoot(new QueryClient());

    await landedOn();
    const { activeConversationId, draftConversationIds } =
      useConversationStore.getState();
    expect(draftConversationIds.has(activeConversationId!)).toBe(true);
  });
});

describe("URL path is kept when it already names the key", () => {
  test("leaves an app viewer URL that already names the resolved key alone", async () => {
    showPath(routes.conversation("c1", SAMPLE_APP.appId));

    renderColdBoot(new QueryClient(), "c1");

    await waitFor(() => {
      expect(useConversationStore.getState().activeConversationId).toBe("c1");
    });
    /* A rewrite here would drop the app segment on every reload. */
    expect(navigateMock).not.toHaveBeenCalled();
  });
});

describe("a URL naming a retired draft", () => {
  /* The entries the open pushed still name the draft; the row is under the id
     the send came back with, and nothing else resolves one to the other. */
  beforeEach(() => {
    useConversationStore
      .getState()
      .recordDraftReplacement("draft-1", "conv-server-1");
  });

  test("redirects onto the row the send created", async () => {
    showPath(routes.conversation("draft-1"));

    renderColdBoot(new QueryClient(), "draft-1");

    await waitFor(() => {
      expect(navigateMock).toHaveBeenCalledWith(
        routes.conversation("conv-server-1"),
        { replace: true },
      );
    });
  });

  test("keeps the app segment, so the redirect does not close the app", async () => {
    showPath(routes.conversation("draft-1", SAMPLE_APP.appId));

    renderColdBoot(new QueryClient(), "draft-1");

    await waitFor(() => {
      expect(navigateMock).toHaveBeenCalledWith(
        routes.conversation("conv-server-1", SAMPLE_APP.appId),
        { replace: true },
      );
    });
  });

  test("redirects after a reload, which keeps the entry but not the store", async () => {
    /* The reload's store is seeded from the tab's storage alone: an empty key
       would leave this assignment with nothing to redirect. */
    useConversationStore.setState({
      draftReplacements: readStoredDraftReplacements(),
    });
    showPath(routes.conversation("draft-1"));

    renderColdBoot(new QueryClient(), "draft-1");

    await waitFor(() => {
      expect(navigateMock).toHaveBeenCalledWith(
        routes.conversation("conv-server-1"),
        { replace: true },
      );
    });
  });

  test("leaves the row itself alone, so the redirect cannot loop", async () => {
    showPath(routes.conversation("conv-server-1"));

    renderColdBoot(new QueryClient(), "conv-server-1");

    await waitFor(() => {
      expect(useConversationStore.getState().activeConversationId).toBe(
        "conv-server-1",
      );
    });
    expect(navigateMock).not.toHaveBeenCalled();
  });
});

describe("startNewConversation carries the app the viewer keeps", () => {
  let restoreViewport: (() => void) | undefined;

  beforeEach(() => {
    /* A wide viewport, the only shape with a side-by-side app layout. */
    restoreViewport = stubViewportAxes({ narrow: false, coarsePointer: false });
    showPath(routes.conversation("c1"));
  });

  afterEach(() => {
    restoreViewport?.();
    useViewerStore.getState().reset();
  });

  /** The path the loader navigated to for a fresh draft, and that draft's id. */
  async function startFreshChat(): Promise<{ draftId: string; path: string }> {
    const { result } = renderColdBoot(new QueryClient(), "c1");
    await waitFor(() => {
      expect(useConversationStore.getState().activeConversationId).toBe("c1");
    });
    navigateMock.mockClear();
    act(() => {
      result.current.startNewConversation();
    });
    const draftId = useConversationStore.getState().activeConversationId;
    if (draftId === null || draftId === "c1") {
      throw new Error("expected a fresh draft to be selected");
    }
    return {
      draftId,
      path: (navigateMock.mock.calls[0] as unknown as [string])[0],
    };
  }

  test("names the open app, so the new chat opens beside it", async () => {
    showOpenAppRoute({ conversationId: "c1" });

    const { draftId, path } = await startFreshChat();

    expect(path).toBe(routes.conversation(draftId, SAMPLE_APP.appId));
    expect(path).toEndWith(`/app/${SAMPLE_APP.appId}`);
  });

  test("names no app when the viewer is on the chat", async () => {
    const { draftId, path } = await startFreshChat();

    expect(path).toBe(routes.conversation(draftId));
  });
});
