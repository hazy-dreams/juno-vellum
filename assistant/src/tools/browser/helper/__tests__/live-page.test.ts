import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  spyOn,
  test,
} from "bun:test";

import type { HelperPageEvent } from "../../../../api/responses/helper-page-event.js";
import * as operations from "../../../../browser/operations.js";
import { ROUTES as BROWSER_ROUTES } from "../../../../runtime/routes/browser-routes.js";
import { ROUTES } from "../../../../runtime/routes/helper-page-routes.js";
import { browserManager } from "../../browser-manager.js";
import { browserCliConversationKey } from "../../session-key.js";
import {
  assignHelperPage,
  createHelperPage,
  findOpenPageOfHelper,
} from "../helper-pages.js";
import {
  askedNow,
  controlState,
  isPersonOnPage,
  releaseControl,
  runPageAction,
  sendPersonInput,
  takeControl,
  waitForPerson,
} from "../page-control.js";
import { confirmPicture, watchPage } from "../page-stream.js";

/** A page in a browser that isn't there. */
class FakePage {
  title = "Shop";
  /** How long the page takes to react to anything. */
  reactsAfterMs = 0;
  sent: { method: string; params?: Record<string, unknown> }[] = [];
  sessions = 0;
  private showFrame: (frame: unknown) => void = () => {};

  context() {
    return {
      newCDPSession: async () => {
        this.sessions += 1;
        return {
          send: async (method: string, params?: Record<string, unknown>) => {
            this.sent.push({ method, params });
            if (this.reactsAfterMs) {
              await Bun.sleep(this.reactsAfterMs);
            }
            return method === "Page.getNavigationHistory"
              ? {
                  currentIndex: 0,
                  entries: [{ url: "https://shop.test/", title: this.title }],
                }
              : {};
          },
          on: (_event: string, handler: (frame: unknown) => void) => {
            this.showFrame = handler;
          },
          detach: async () => {
            this.sessions -= 1;
          },
        };
      },
    };
  }
  on() {}
  off() {}

  show(picture: string) {
    this.showFrame({
      data: picture,
      sessionId: 1,
      metadata: { deviceWidth: 1280, deviceHeight: 720 },
    });
  }

  mouse() {
    return this.sent
      .filter(({ method }) => method === "Input.dispatchMouseEvent")
      .map(({ params }) => params?.type);
  }
}

const open = new Map<string, FakePage>();
const spies = [
  spyOn(browserManager, "hasPage").mockImplementation((key) => open.has(key)),
  spyOn(browserManager, "getRawPage").mockImplementation((key) =>
    open.get(key),
  ),
  spyOn(browserManager, "getOrCreateSessionPage").mockImplementation(
    async (key) => open.get(key) as never,
  ),
];
afterAll(() => {
  for (const spy of spies) {
    spy.mockRestore();
  }
});

let reference: string;
let key: string;
let page: FakePage;
beforeEach(() => {
  reference = createHelperPage();
  assignHelperPage(reference, "helper-chat", `helper-of-${reference}`);
  key = browserCliConversationKey(reference);
  page = new FakePage();
  open.set(key, page);
});
afterEach(() => {
  releaseControl(key, "me");
  open.clear();
});

const route = (operationId: string) =>
  ROUTES.find((candidate) => candidate.operationId === operationId)!;

describe("stepping in", () => {
  test("waits for what the helper is doing, then holds its next action back", async () => {
    let finish = () => {};
    const action = runPageAction(
      key,
      () => new Promise<void>((resolve) => (finish = resolve)),
    );
    takeControl(key, "me");
    expect(controlState(key, "me")).toBe("starting");
    expect(controlState(key, "someone")).toBe("other");
    expect(await sendPersonInput(key, "me", [{ type: "key", key: "a" }])).toBe(
      false,
    );

    finish();
    await action;
    await Bun.sleep(0);
    expect(controlState(key, "me")).toBe("yours");

    let helper = "waiting";
    const next = waitForPerson(key, askedNow()).then((person) => {
      helper = person;
    });
    await Bun.sleep(5);
    expect(helper).toBe("waiting");
    releaseControl(key, "me");
    await next;
    expect(helper).toBe("was_here");
    expect(await waitForPerson(key, askedNow())).toBe("none");
  });

  test("waits for every browser command that is still running on the page", async () => {
    const finish: (() => void)[] = [];
    const execute = spyOn(
      operations,
      "executeBrowserOperation",
    ).mockImplementation(async () => {
      await new Promise<void>((resolve) => finish.push(resolve));
      return { content: "done", isError: false };
    });
    const command = () =>
      BROWSER_ROUTES[0]!.handler({
        body: { operation: "snapshot", sessionId: reference },
      });
    const commands = [command(), command()];
    await Bun.sleep(5);
    takeControl(key, "me");
    expect(controlState(key, "me")).toBe("starting");
    finish[1]!();
    await commands[1];
    await Bun.sleep(0);
    expect(controlState(key, "me")).toBe("starting");
    finish[0]!();
    await commands[0];
    await Bun.sleep(0);
    expect(controlState(key, "me")).toBe("yours");

    expect(await command()).toMatchObject({ isError: true });
    expect(execute).toHaveBeenCalledTimes(2);
    execute.mockRestore();
  });

  test("holds back every action the helper asked for before it knew", async () => {
    const first = askedNow();
    const second = askedNow();
    takeControl(key, "me");
    releaseControl(key, "me");
    expect(await waitForPerson(key, first)).toBe("was_here");
    expect(await waitForPerson(key, second)).toBe("was_here");
    expect(await waitForPerson(key, askedNow())).toBe("none");
  });

  test("lets go of the mouse when the person leaves mid drag", async () => {
    takeControl(key, "me");
    await sendPersonInput(key, "me", [
      { type: "press", x: 1, y: 1 },
      { type: "move", x: 9, y: 9 },
    ]);
    releaseControl(key, "me");
    await Bun.sleep(0);
    expect(page.mouse()).toEqual([
      "mouseMoved",
      "mousePressed",
      "mouseMoved",
      "mouseReleased",
    ]);
  });

  for (const type of ["click", "press"] as const) {
    test(`finishes a ${type} on a slow page before the helper gets it back`, async () => {
      takeControl(key, "me");
      const helper = waitForPerson(key, askedNow());
      page.reactsAfterMs = 10;
      const input = sendPersonInput(key, "me", [{ type, x: 1, y: 1 }]);
      await Bun.sleep(5);
      expect(page.mouse()).toEqual(["mouseMoved"]);

      releaseControl(key, "me");
      expect(await helper).toBe("was_here");
      expect(await input).toBe(true);
      expect(page.mouse()).toEqual([
        "mouseMoved",
        "mousePressed",
        "mouseReleased",
      ]);
    });
  }

  test("whoever steps in next waits for the click before", async () => {
    takeControl(key, "someone");
    page.reactsAfterMs = 10;
    const click = sendPersonInput(key, "someone", [
      { type: "click", x: 1, y: 1 },
    ]);
    await Bun.sleep(5);
    takeControl(key, "me");
    expect(controlState(key, "me")).toBe("starting");
    await click;
    await Bun.sleep(0);
    expect(page.mouse().at(-1)).toBe("mouseReleased");
    expect(controlState(key, "me")).toBe("yours");
  });

  test("whoever steps in last has the page", () => {
    takeControl(key, "someone");
    takeControl(key, "me");
    expect(controlState(key, "someone")).toBe("other");
    releaseControl(key, "someone");
    expect(isPersonOnPage(key)).toBe(true);
  });
});

describe("the live picture", () => {
  /** Starts watching, and collects what arrives. */
  function watch() {
    const stop = new AbortController();
    const events: HelperPageEvent[] = [];
    const ended = (async () => {
      for await (const event of watchPage(key, "me", stop.signal)) {
        events.push(event);
      }
    })();
    return {
      events,
      ended,
      stop: () => stop.abort(),
      pictures: () =>
        events.flatMap((event) =>
          event.type === "picture" ? [event.jpeg] : [],
        ),
    };
  }

  test("pauses for a slow viewer and carries on with the newest picture", async () => {
    const viewer = watch();
    await Bun.sleep(5);
    for (let i = 1; i <= 6; i++) {
      page.show(`picture ${i}`);
      await Bun.sleep(70);
    }
    expect(viewer.pictures()).toEqual(["picture 1", "picture 2", "picture 3"]);

    confirmPicture(key, "me", 1);
    await Bun.sleep(70);
    expect(viewer.pictures().at(-1)).toBe("picture 6");
    expect(viewer.pictures()).toHaveLength(4);

    // Confirmations can arrive out of order.
    confirmPicture(key, "me", 4);
    confirmPicture(key, "me", 1);
    page.show("picture 7");
    await Bun.sleep(70);
    expect(viewer.pictures().at(-1)).toBe("picture 7");

    viewer.stop();
    await viewer.ended;
    expect(page.sessions).toBe(0);
  });

  test("says who is using the page, and when it closes", async () => {
    const viewer = watch();
    await Bun.sleep(5);
    expect(viewer.events).toEqual([
      {
        type: "page",
        url: "https://shop.test/",
        title: "Shop",
        control: "none",
      },
    ]);
    takeControl(key, "me");
    await Bun.sleep(70);
    expect(viewer.events.at(-1)).toMatchObject({ control: "yours" });

    open.delete(key);
    releaseControl(key, "me");
    await viewer.ended;
    expect(viewer.events.at(-1)).toEqual({ type: "closed" });
  });
});

describe("routes", () => {
  test("find a helper's page only while it is open", () => {
    const helper = `helper-of-${reference}`;
    expect(findOpenPageOfHelper(helper)).toBe(reference);
    open.delete(key);
    expect(
      route("subagent_page").handler({ pathParams: { id: helper } }),
    ).toEqual({ page: null });
    expect(() =>
      route("helper_page_watch").handler({
        pathParams: { page: reference },
        queryParams: { viewerId: "me" },
      }),
    ).toThrow("no longer open");
  });

  test("only reach pages of helpers, and only for the owner", () => {
    open.set(browserCliConversationKey("private"), page);
    expect(() =>
      route("helper_page_take_control").handler({
        pathParams: { page: "private" },
        body: { viewerId: "me" },
      }),
    ).toThrow("no longer open");
    expect(ROUTES.every((candidate) => candidate.requireGuardian)).toBe(true);
  });

  test("refuse input from someone who hasn't stepped in", async () => {
    const input = route("helper_page_input").handler({
      pathParams: { page: reference },
      body: { viewerId: "me", events: [{ type: "text", text: "hi" }] },
    });
    await expect(input).rejects.toThrow("not in control");
  });

  test("stop the browser's picture when the viewer leaves", async () => {
    const stream = route("helper_page_watch").handler({
      pathParams: { page: reference },
      queryParams: { viewerId: "me" },
    }) as ReadableStream<Uint8Array>;
    const reader = stream.getReader();
    const { value } = await reader.read();
    expect(new TextDecoder().decode(value)).toStartWith('data: {"type":"page"');
    expect(page.sessions).toBe(1);
    await reader.cancel();
    expect(page.sessions).toBe(0);
  });
});
