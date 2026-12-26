import { describe, expect, test } from "bun:test";

import type { CdpClient } from "../../cdp-client/types.js";
import {
  isFinalOrderButton,
  readClickedButton,
  readPressedButton,
} from "../order-guard.js";

/** Runs the page script against a stand-in for an element on the page. */
function pageWith(element: object): CdpClient {
  return {
    send: async (method: string, params: Record<string, unknown>) => {
      if (method === "DOM.resolveNode") {
        return { object: { objectId: "element" } };
      }
      const run = new Function(
        "Node",
        `return (${params.functionDeclaration as string})`,
      )({ ELEMENT_NODE: 1 });
      const [{ value }] = params.arguments as [{ value: unknown }];
      return { result: { value: run.call(element, value) } };
    },
  } as unknown as CdpClient;
}

describe("isFinalOrderButton", () => {
  test.each([
    "Place order",
    "Place your order",
    "Submit Order",
    "Complete purchase",
    "Complete booking",
    "Confirm and pay",
    "Agree & Pay",
    "Buy now",
    "Buy it now",
    "Pay",
    "Pay now",
    "Pay $42.10",
    "Pay US$42.10",
    "Pay with PayPal",
    "Start my paid membership",
  ])("stops at %s", (name) => {
    expect(isFinalOrderButton(name)).toBe(true);
  });

  test.each([
    "",
    "Add to cart",
    "Checkout",
    "Proceed to checkout",
    "Continue to payment",
    "Continue",
    "Your orders",
    "Track order",
    "Order history",
    "Payment methods",
    "Sort by price: $10 to $20",
    "Select flight, $128",
    "Review order",
    "Pay bills",
    "Buy a gift card",
    "Search",
  ])("lets %s through", (name) => {
    expect(isFinalOrderButton(name)).toBe(false);
  });
});

describe("readClickedButton", () => {
  function clicked(
    attributes: Record<string, string>,
    innerText: string,
    iconText?: string,
  ) {
    const button = {
      nodeType: 1,
      tagName: "BUTTON",
      title: attributes.title ?? "",
      innerText,
      getAttribute: (name: string) => attributes[name] ?? null,
      matches: () => false,
      closest: () => button,
      getRootNode: () => ({
        getElementById: (id: string) =>
          id === "pay-label" ? { textContent: "Pay" } : null,
      }),
      querySelectorAll: () =>
        iconText ? [{ getAttribute: () => null, textContent: iconText }] : [],
    };
    return readClickedButton(pageWith(button), 1);
  }

  test.each([
    [{ "aria-label": "Pay" }, "Pay"],
    [{ title: "Pay" }, "Pay"],
    [{ "aria-label": "Total $42.10" }, " Pay\n"],
    [{ "aria-labelledby": "missing pay-label" }, ""],
  ])("finds the order button behind %j and %j", async (attributes, text) => {
    expect(isFinalOrderButton(await clicked(attributes, text))).toBe(true);
  });

  test("finds an order button named only by its icon", async () => {
    expect(isFinalOrderButton(await clicked({}, "", "Pay"))).toBe(true);
  });

  test("doesn't read two harmless names as one order", async () => {
    const names = await clicked({ "aria-label": "Payment" }, "Now");
    expect(isFinalOrderButton(names)).toBe(false);
  });
});

describe("readPressedButton", () => {
  const pay = {
    type: "submit",
    tagName: "BUTTON",
    title: "",
    innerText: "Pay",
    getAttribute: () => null,
    querySelectorAll: () => [],
  };
  const checkbox = {
    nodeType: 1,
    type: "checkbox",
    tagName: "INPUT",
    form: { elements: [pay] },
    closest: () => checkbox,
    matches: () => false,
  };

  test("Enter in a form's field presses its submit button, Space doesn't", async () => {
    const page = pageWith(checkbox);
    expect(await readPressedButton(page, 1, "enter")).toBe("Pay");
    expect(await readPressedButton(page, 1, "space")).toBe("");
  });
});
