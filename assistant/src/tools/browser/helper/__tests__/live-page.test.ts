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
import type { HelperPage } from "../helper-page.js";
import {
  assignHelperPage,
  createHelperPage,
  getHelperPage,
  releaseHelperPage,
} from "../helper-pages.js";
import { confirmPicture, watchPage } from "../page-stream.js";

/** A browser tab without a browser. */
class FakeTab {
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
            await this.onMouse[String(params?.type)]?.();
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
  private onDialog?: (dialog: unknown) => void;
  on(event: string, handler: (dialog: unknown) => void) {
    if (event === "dialog") {
      this.onDialog = handler;
    }
  }
  off(event: string) {
    if (event === "dialog") {
      this.onDialog = undefined;
    }
  }

  /** The page asks something, and hears no from a browser nobody listens to. */
  ask(message: string): Promise<string | boolean> {
    return new Promise((answer) => {
      if (!this.onDialog) {
        answer(false);
      }
      this.onDialog?.({
        type: () => "prompt",
        message: () => message,
        defaultValue: () => "",
        accept: async (text: string) => answer(text),
        dismiss: async () => answer(false),
      });
    });
  }

  /** What the page does when the mouse button goes down or up. */
  onMouse: Record<string, () => Promise<unknown>> = {};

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

const open = new Map<string, FakeTab>();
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

let page: HelperPage;
let tab: FakeTab;
beforeEach(() => {
  const reference = createHelperPage();
  assignHelperPage(reference, "helper-chat", `helper-of-${reference}`);
  page = getHelperPage(reference)!;
  tab = new FakeTab();
  open.set(page.key, tab);
});
afterEach(() => {
  page.giveBack("me");
  open.clear();
});

const route = (operationId: string) =>
  ROUTES.find((candidate) => candidate.operationId === operationId)!;

describe("stepping in", () => {
  /** The helper does something, and says what it was told about a person. */
  const helperActs = () =>
    page.actForHelper(async (personWasHere) => ({ personWasHere }));

  test("waits for what the helper is doing, then holds its next action back", async () => {
    let finish = () => {};
    const action = page.actForHelper(async () => {
      await new Promise<void>((resolve) => (finish = resolve));
      return {};
    });
    await Bun.sleep(0);
    page.stepIn("me");
    const input = page.sendInput("me", [{ type: "press", x: 1, y: 1 }]);
    await Bun.sleep(5);
    expect(page.controlFor("me")).toBe("starting");
    expect(page.controlFor("someone")).toBe("other");
    expect(tab.mouse()).toEqual([]);

    finish();
    await action;
    expect(await input).toBe(true);
    expect(page.controlFor("me")).toBe("yours");

    let helper: { personWasHere: boolean } | undefined;
    const next = helperActs().then((result) => (helper = result));
    await Bun.sleep(5);
    expect(helper).toBeUndefined();
    page.giveBack("me");
    await next;
    expect(helper).toEqual({ personWasHere: true });
    expect(await helperActs()).toEqual({ personWasHere: false });
  });

  test("waits for a browser command of the assistant, and keeps the next out", async () => {
    let finish = () => {};
    const execute = spyOn(
      operations,
      "executeBrowserOperation",
    ).mockImplementation(async () => {
      await new Promise<void>((resolve) => (finish = resolve));
      return { content: "done", isError: false };
    });
    const command = () =>
      BROWSER_ROUTES[0]!.handler({
        body: { operation: "snapshot", sessionId: page.reference },
      });
    const running = command();
    await Bun.sleep(5);
    page.stepIn("me");
    await Bun.sleep(5);
    expect(page.controlFor("me")).toBe("starting");
    finish();
    expect(await running).toMatchObject({ isError: false });
    await Bun.sleep(0);
    expect(page.controlFor("me")).toBe("yours");

    expect(await command()).toMatchObject({ isError: true });
    expect(execute).toHaveBeenCalledTimes(1);
    execute.mockRestore();
  });

  test("tells every action the helper asked for before it knew", async () => {
    page.stepIn("me");
    const asked = [helperActs(), helperActs()];
    await Bun.sleep(5);
    page.giveBack("me");
    expect(await Promise.all(asked)).toEqual([
      { personWasHere: true },
      { personWasHere: true },
    ]);
    expect(await helperActs()).toEqual({ personWasHere: false });
  });

  test("a helper that is stopped doesn't wait for the person", async () => {
    page.stepIn("me");
    const stop = new AbortController();
    const waiting = page.actForHelper(async () => ({}), stop.signal);
    await Bun.sleep(5);
    stop.abort();
    expect(await waiting).toBeUndefined();
  });

  test("lets go of the mouse when the person leaves mid drag", async () => {
    page.stepIn("me");
    await page.sendInput("me", [
      { type: "press", x: 1, y: 1 },
      { type: "move", x: 9, y: 9 },
    ]);
    page.giveBack("me");
    await helperActs();
    expect(tab.mouse()).toEqual([
      "mouseMoved",
      "mousePressed",
      "mouseMoved",
      "mouseReleased",
    ]);
  });

  for (const type of ["click", "press"] as const) {
    test(`finishes a ${type} on a slow page before anyone else gets it`, async () => {
      page.stepIn("someone");
      tab.reactsAfterMs = 10;
      const input = page.sendInput("someone", [{ type, x: 1, y: 1 }]);
      const helper = page.actForHelper(async () => ({ mouse: tab.mouse() }));
      await Bun.sleep(5);
      expect(tab.mouse()).toEqual(["mouseMoved"]);

      page.stepIn("me");
      expect(page.controlFor("me")).toBe("starting");
      expect(await input).toBe(true);
      page.giveBack("me");
      expect(await helper).toEqual({
        mouse: ["mouseMoved", "mousePressed", "mouseReleased"],
      });
    });
  }

  describe("with a popup", () => {
    const click = { type: "click", x: 1, y: 1 } as const;
    const answers: (string | boolean)[] = [];
    const answer = (dialog: number, text?: string) =>
      ({ type: "answer", dialog, accept: text !== undefined, text }) as const;

    beforeEach(async () => {
      answers.length = 0;
      page.stepIn("me");
      await Bun.sleep(0);
      tab.onMouse.mouseReleased = async () => {
        answers.push(await tab.ask("First?"));
        answers.push(await tab.ask("Second?"));
      };
      await page.sendInput("me", [click]);
    });

    test("asks the person, one popup at a time", async () => {
      const first = page.dialog!;
      expect(first.message).toBe("First?");
      const clicked = tab.mouse().length;
      await page.sendInput("me", [click]);
      expect(tab.mouse()).toHaveLength(clicked);

      await page.sendInput("me", [
        answer(first.number, "Juno"),
        answer(first.number, "again"),
      ]);
      expect(page.dialog?.message).toBe("Second?");
      expect(answers).toEqual(["Juno"]);

      await page.sendInput("me", [answer(page.dialog!.number)]);
      expect(page.dialog).toBeUndefined();
      expect(answers).toEqual(["Juno", false]);
    });

    test("says no and lets the helper go on when the person leaves", async () => {
      page.giveBack("me");
      expect(await helperActs()).toEqual({ personWasHere: true });
      expect(answers).toEqual([false, false]);
      expect(page.dialog).toBeUndefined();
    });
  });

  test("lets go of the mouse after a popup that opened on mouse down", async () => {
    tab.onMouse.mousePressed = () => tab.ask("Sure?");
    page.stepIn("me");
    await page.sendInput("me", [
      { type: "press", x: 1, y: 1 },
      { type: "release", x: 1, y: 1 },
      { type: "answer", dialog: 1, accept: true },
    ]);
    expect(tab.mouse().at(-1)).toBe("mouseReleased");
  });

  test("whoever steps in last has the page", async () => {
    page.stepIn("someone");
    page.stepIn("me");
    expect(page.controlFor("someone")).toBe("other");
    page.giveBack("someone");
    await Bun.sleep(0);
    expect(page.controlFor("me")).toBe("yours");
  });
});

describe("the live picture", () => {
  /** Starts watching, and collects what arrives. */
  function watch() {
    const stop = new AbortController();
    const events: HelperPageEvent[] = [];
    const ended = (async () => {
      for await (const event of watchPage(page, "me", stop.signal)) {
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
      tab.show(`picture ${i}`);
      await Bun.sleep(70);
    }
    expect(viewer.pictures()).toEqual(["picture 1", "picture 2", "picture 3"]);

    confirmPicture(page.reference, "me", 1);
    await Bun.sleep(70);
    expect(viewer.pictures().at(-1)).toBe("picture 6");
    expect(viewer.pictures()).toHaveLength(4);

    // Confirmations can arrive out of order.
    confirmPicture(page.reference, "me", 4);
    confirmPicture(page.reference, "me", 1);
    tab.show("picture 7");
    await Bun.sleep(70);
    expect(viewer.pictures().at(-1)).toBe("picture 7");

    viewer.stop();
    await viewer.ended;
    expect(tab.sessions).toBe(0);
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
    page.stepIn("me");
    await Bun.sleep(70);
    expect(viewer.events.at(-1)).toMatchObject({ control: "yours" });

    open.delete(page.key);
    releaseHelperPage(page.reference);
    await viewer.ended;
    expect(viewer.events.at(-1)).toEqual({ type: "closed" });
  });

  test("starts when the helper opens the page", async () => {
    open.delete(page.key);
    const viewer = watch();
    await Bun.sleep(5);
    expect(viewer.events).toEqual([{ type: "heartbeat" }]);

    await page.actForHelper(async () => open.set(page.key, tab));
    await Bun.sleep(5);
    expect(viewer.events.at(-1)).toMatchObject({ type: "page", title: "Shop" });
    viewer.stop();
    await viewer.ended;
  });

  test("ends when the helper finishes without opening a page", async () => {
    open.delete(page.key);
    const viewer = watch();
    await Bun.sleep(5);
    releaseHelperPage(page.reference);
    await viewer.ended;
    expect(viewer.events.at(-1)).toEqual({ type: "closed" });
  });
});

describe("routes", () => {
  test("find the page of a helper", () => {
    const find = (id: string) =>
      route("subagent_page").handler({ pathParams: { id } });
    expect(find([...page.helperIds][0]!)).toEqual({ page: page.reference });
    expect(find("another-helper")).toEqual({ page: null });
  });

  test("only reach pages of helpers, and only for the owner", async () => {
    open.set("browser-cli:private", tab);
    expect(() =>
      route("helper_page_take_control").handler({
        pathParams: { page: "private" },
        body: { viewerId: "me" },
      }),
    ).toThrow("no longer open");
    const watched = route("helper_page_watch").handler({
      pathParams: { page: "private" },
      queryParams: { viewerId: "me" },
    }) as ReadableStream<Uint8Array>;
    expect(await new Response(watched).text()).toBe(
      'data: {"type":"closed"}\n\n',
    );
    expect(ROUTES.every((candidate) => candidate.requireGuardian)).toBe(true);
  });

  test("refuse input from someone who hasn't stepped in", async () => {
    const input = route("helper_page_input").handler({
      pathParams: { page: page.reference },
      body: { viewerId: "me", events: [{ type: "text", text: "hi" }] },
    });
    await expect(input).rejects.toThrow("not in control");
  });

  test("stop the browser's picture when the viewer leaves", async () => {
    const stream = route("helper_page_watch").handler({
      pathParams: { page: page.reference },
      queryParams: { viewerId: "me" },
    }) as ReadableStream<Uint8Array>;
    const reader = stream.getReader();
    const { value } = await reader.read();
    expect(new TextDecoder().decode(value)).toStartWith('data: {"type":"page"');
    expect(tab.sessions).toBe(1);
    await reader.cancel();
    expect(tab.sessions).toBe(0);
  });
});
