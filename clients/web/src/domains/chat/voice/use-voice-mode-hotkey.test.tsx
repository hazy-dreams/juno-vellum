import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { act, cleanup, renderHook } from "@testing-library/react";
import { MemoryRouter } from "react-router";

let onElectron = false;
mock.module("@/runtime/is-electron", () => ({
  isElectron: () => onElectron,
}));

/**
 * The shared toggle the voice key's double tap also calls. Mocked rather than
 * exercised: what belongs to this hook is *that* a press reaches it, not what
 * happens afterwards, which `start-voice-request` owns and tests.
 */
const toggleVoiceFromSurface = mock(() => {});
mock.module("@/domains/chat/voice/live-voice/start-voice-request", () => ({
  toggleVoiceFromSurface,
}));

const { useLiveVoiceStore } =
  await import("@/domains/chat/voice/live-voice/live-voice-store");
const {
  LS_VOICE_MODE_ACTIVATION_KEY,
  keyboardDefaultActivator,
  writeVoiceModeActivator,
} = await import("@/utils/voice-mode-activation");
const { useVoiceModeHotkey } =
  await import("@/domains/chat/voice/use-voice-mode-hotkey");

/** The hook navigates when nothing is registered, so it needs a router. */
function renderVoiceModeHotkey(options?: { enabled?: boolean }) {
  return renderHook(() => useVoiceModeHotkey(options), {
    wrapper: ({ children }) => <MemoryRouter>{children}</MemoryRouter>,
  });
}

const stop = mock(() => {});

/** The default chord, as the DOM would deliver it. */
function chordEvent(): KeyboardEvent {
  const activator = keyboardDefaultActivator();
  const modifiers = activator.kind === "key" ? activator.modifiers : [];
  return new KeyboardEvent("keydown", {
    key: "V",
    code: "KeyV",
    ctrlKey: modifiers.includes("control"),
    metaKey: modifiers.includes("command"),
    shiftKey: modifiers.includes("shift"),
    altKey: false,
    cancelable: true,
    bubbles: true,
  });
}

beforeEach(() => {
  onElectron = false;
  toggleVoiceFromSurface.mockClear();
  stop.mockClear();
  localStorage.removeItem(LS_VOICE_MODE_ACTIVATION_KEY);
  useLiveVoiceStore.getState().reset();
  useLiveVoiceStore.getState().setControls({
    stop,
    release: () => {},
    interrupt: () => {},
    setMuted: () => {},
    setOutputMuted: () => {},
    updateConfig: () => {},
  } as unknown as Parameters<
    ReturnType<typeof useLiveVoiceStore.getState>["setControls"]
  >[0]);
});

afterEach(() => {
  cleanup();
  useLiveVoiceStore.getState().reset();
});

describe("useVoiceModeHotkey", () => {
  test("starts a session through the shared surface entry", () => {
    renderVoiceModeHotkey();
    const event = chordEvent();

    window.dispatchEvent(event);

    expect(toggleVoiceFromSurface).toHaveBeenCalledTimes(1);
    expect(event.defaultPrevented).toBe(true);
  });

  test("fires with the composer focused, which is where users reach for voice", () => {
    const textarea = document.createElement("textarea");
    document.body.append(textarea);
    textarea.focus();
    renderVoiceModeHotkey();

    textarea.dispatchEvent(chordEvent());

    expect(toggleVoiceFromSurface).toHaveBeenCalledTimes(1);
    textarea.remove();
  });

  test("hands a press during a session to the same toggle, which ends it", () => {
    useLiveVoiceStore.getState().setState("listening");
    renderVoiceModeHotkey();

    window.dispatchEvent(chordEvent());

    expect(toggleVoiceFromSurface).toHaveBeenCalledTimes(1);
  });

  test("ignores a chord that is not the binding", () => {
    renderVoiceModeHotkey();
    const event = new KeyboardEvent("keydown", {
      key: "K",
      code: "KeyK",
      metaKey: true,
      cancelable: true,
    });

    window.dispatchEvent(event);

    expect(toggleVoiceFromSurface).not.toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(false);
  });

  test("does nothing when the shortcut is turned off", () => {
    writeVoiceModeActivator({ kind: "off" });
    renderVoiceModeHotkey();

    window.dispatchEvent(chordEvent());

    expect(toggleVoiceFromSurface).not.toHaveBeenCalled();
  });

  test("stays out of the way when disabled for the host", () => {
    renderVoiceModeHotkey({ enabled: false });

    window.dispatchEvent(chordEvent());

    expect(toggleVoiceFromSurface).not.toHaveBeenCalled();
  });

  test("starts the same way off a chat route as on one", () => {
    // Settings, Library, the app viewer. The press means the same thing from
    // all of them, so there is no route branch here to get wrong: the entry
    // is handed the request and owns the navigation and the parking.
    renderVoiceModeHotkey();

    // Navigation re-renders the router, so let React flush it.
    act(() => {
      window.dispatchEvent(chordEvent());
    });

    expect(toggleVoiceFromSurface).toHaveBeenCalledTimes(1);
  });

  describe("on the desktop app", () => {
    test("binds no chord, because the host binds Talk globally", () => {
      // A `globalShortcut` fires whether or not the app is focused, so a
      // second listener here would run the same press twice in the app.
      onElectron = true;
      renderVoiceModeHotkey();

      window.dispatchEvent(chordEvent());

      expect(toggleVoiceFromSurface).not.toHaveBeenCalled();
    });

    test("still binds the chord off Electron, where there is no globalShortcut", () => {
      onElectron = false;
      renderVoiceModeHotkey();

      window.dispatchEvent(chordEvent());

      expect(toggleVoiceFromSurface).toHaveBeenCalledTimes(1);
    });
  });
});
