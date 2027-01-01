import { useCallback, useEffect } from "react";
import { useNavigate } from "react-router";

import { isTextEntryElement } from "@/domains/chat/composer-focus";
import { isElectron } from "@/runtime/is-electron";
import { toggleVoiceFromSurface } from "@/domains/chat/voice/live-voice/start-voice-request";
import {
  LS_VOICE_MODE_ACTIVATION_KEY,
  readVoiceModeActivator,
} from "@/utils/voice-mode-activation";
import { eventActivatesPTT } from "@/utils/ptt-activator";
import { watchSetting } from "@/utils/local-settings";

/**
 * Binds the configured voice mode shortcut (Settings, Voice) to starting and
 * ending a live voice session.
 *
 * **Two transports, split by host, never both at once.**
 *
 * On the desktop app the keyboard binding is an Electron `globalShortcut`
 * ("Talk" in Keyboard Shortcuts), registered by main and delivered as a
 * `toggleVoice` command. A key the OS claims system-wide reaches voice from
 * whatever app the user is actually in, which is where they reach for it, and
 * it never touches the DOM. So this hook binds no chord there: a second,
 * focus-scoped copy of the same shortcut would be a strictly weaker duplicate
 * and would fire twice in the app.
 *
 * Off Electron there is no `globalShortcut`, so the chord is bound here, on
 * `window`. It carries a real modifier and so types nothing, which lets it
 * fire with the composer focused: reaching for voice mid-sentence is the
 * point, and a shortcut that only worked with focus outside the textarea
 * would be dead in the state users are actually in.
 *
 * The macOS desktop app has neither: its voice key (`useVoiceKey`) starts and
 * ends a call on a double tap, and this hook binds nothing there.
 *
 * Starting is not this hook's to define. A press is handed to
 * `toggleVoiceFromSurface`, the same entry the voice key's double tap uses and
 * built on the one the companion surface's Talk uses, so every way in stays
 * one behaviour rather than several.
 */
export function useVoiceModeHotkey({
  enabled = true,
}: { enabled?: boolean } = {}): void {
  const navigate = useNavigate();

  const toggleVoiceMode = useCallback(() => {
    toggleVoiceFromSurface(navigate, "voice_key");
  }, [navigate]);

  useEffect(() => {
    // On the desktop app the chord is an Electron `globalShortcut` that main
    // owns; binding it here as well would fire the same press twice whenever
    // the app happens to be focused.
    if (!enabled || typeof window === "undefined" || isElectron()) {
      return;
    }

    let activator = readVoiceModeActivator();
    const unwatchSetting = watchSetting(LS_VOICE_MODE_ACTIVATION_KEY, () => {
      activator = readVoiceModeActivator();
    });

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.repeat || activator.kind === "off") {
        return;
      }
      // Something closer to the user already claimed this key, the terminal
      // taking Ctrl+Shift+V as paste being the case at hand. This listener
      // sits on `window`, so it sees the event after they do; acting anyway
      // would fire both.
      if (event.defaultPrevented) {
        return;
      }
      // A binding with no modifier is a bare character. Yield to whatever the
      // user is typing it into; everywhere else it is still a shortcut.
      if (
        activator.kind === "key" &&
        activator.modifiers.length === 0 &&
        isTextEntryElement(
          event.target instanceof Element ? event.target : null,
        )
      ) {
        return;
      }
      if (!eventActivatesPTT(event, activator)) {
        return;
      }
      event.preventDefault();
      toggleVoiceMode();
    };

    window.addEventListener("keydown", onKeyDown);
    return () => {
      unwatchSetting();
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [enabled, toggleVoiceMode]);
}
