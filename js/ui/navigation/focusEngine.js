import { Router } from "./routerState.js";
import { focusWithoutScroll } from "./focusWithoutScroll.js";
import { Platform } from "../../platform/index.js";
import { noteVidaaNavigationKeyDown, noteVidaaNavigationKeyUp } from "./vidaaNavigationActivity.js";

// Hold detection must use when the key was pressed/released, not when a busy main thread got to the
// event: a late keyup would otherwise turn a short OK press into a long press (Android uses key events too).
function keyEventTime(event) {
  const timeStamp = Number(event?.timeStamp);
  return Number.isFinite(timeStamp) && timeStamp > 0 ? timeStamp : 0;
}

function buildNormalizedEvent(event) {
  const normalizedKey = Platform.normalizeKey(event);
  const normalizedCode = Number(normalizedKey.keyCode || 0);

  return {
    key: normalizedKey.key,
    code: normalizedKey.code,
    keyName: normalizedKey.keyName,
    target: event?.target || null,
    altKey: Boolean(event?.altKey),
    ctrlKey: Boolean(event?.ctrlKey),
    shiftKey: Boolean(event?.shiftKey),
    metaKey: Boolean(event?.metaKey),
    repeat: Boolean(event?.repeat),
    isComposing: Boolean(event?.isComposing),
    defaultPrevented: Boolean(event?.defaultPrevented),
    isArrow: Boolean(normalizedKey.isArrow),
    isEnter: Boolean(normalizedKey.isEnter),
    isBack: Boolean(normalizedKey.isBack),
    keyCode: normalizedCode,
    which: normalizedCode,
    originalKeyCode: Number(normalizedKey.originalKeyCode || event?.keyCode || 0),
    keyDownDurationMs: 0,
    preventDefault: () => {
      if (typeof event?.preventDefault === "function") {
        event.preventDefault();
      }
    },
    stopPropagation: () => {
      if (typeof event?.stopPropagation === "function") {
        event.stopPropagation();
      }
    },
    stopImmediatePropagation: () => {
      if (typeof event?.stopImmediatePropagation === "function") {
        event.stopImmediatePropagation();
      }
    }
  };
}

function hasActiveModal() {
  return Boolean(globalThis?.document?.body?.classList?.contains("nuvio-modal-open"));
}

// Back aliases share one identity so a native editor's Back keyup is matched.
function nativeTextKeyIdentity(event) {
  const code = Number(event.keyCode || 0);
  return [27, 461, 10009].includes(code) ? "back" : `code:${code}`;
}

const BACK_DEBOUNCE_MS = 250;
const VIDAA_SELECT_KEY_CODE = 13;
// Remotes start auto-repeat after roughly 300-500 ms, then repeat faster.
const VIDAA_HELD_KEY_MAX_GAP_MS = 700;

export const FocusEngine = {
  lastBackHandledAt: 0,
  lastPointerFocusTarget: null,
  pointerMoveFrame: null,
  pendingPointerMoveEvent: null,
  activeKeyDownStartedAt: new Map(),
  vidaaLastKeyDownAt: new Map(),
  activeBackKeyIdentities: new Set(),
  nativeTextKeyIdentities: new Set(),
  overlayHandler: null,

  setOverlayHandler(handler) {
    this.overlayHandler = handler || null;
  },

  init() {
    this.boundHandleKey = this.handleKey.bind(this);
    this.boundHandleKeyUp = this.handleKeyUp.bind(this);
    // Android drops the keys of a window that lost focus. A TV can background
    // the app with a key still held, so its keyup never arrives; drop the
    // tracking here too or the Back latch swallows the next Back press.
    this.boundResetActiveKeys = this.resetActiveKeys.bind(this);
    this.boundResetActiveKeysWhenHidden = () => {
      if (document.hidden || document.webkitHidden) {
        this.boundResetActiveKeys();
      }
    };
    this.boundHandlePointerMove = this.handlePointerMove.bind(this);
    this.boundHandlePointerClick = this.handlePointerClick.bind(this);
    document.addEventListener("keydown", this.boundHandleKey, true);
    document.addEventListener("keyup", this.boundHandleKeyUp, true);
    window.addEventListener("blur", this.boundResetActiveKeys);
    document.addEventListener("visibilitychange", this.boundResetActiveKeysWhenHidden);
    document.addEventListener("webkitvisibilitychange", this.boundResetActiveKeysWhenHidden);
    if (Platform.isWebOS() || Platform.isVidaa()) {
      document.addEventListener("mousemove", this.boundHandlePointerMove, true);
      document.addEventListener("pointermove", this.boundHandlePointerMove, true);
      document.addEventListener("click", this.boundHandlePointerClick, true);
      if (Platform.isWebOS()) {
        document.documentElement?.classList?.add("webos-pointer-remote");
        document.body?.classList?.add("webos-pointer-remote");
      } else {
        document.documentElement?.classList?.add("vidaa-pointer-remote");
        document.body?.classList?.add("vidaa-pointer-remote");
      }
    }
  },

  handleBack(event, normalizedEvent = buildNormalizedEvent(event)) {
    const now = Date.now();
    const elapsedSinceHandled = now - Number(this.lastBackHandledAt || 0);
    if (normalizedEvent.repeat || elapsedSinceHandled < BACK_DEBOUNCE_MS) {
      normalizedEvent.preventDefault();
      normalizedEvent.stopPropagation();
      normalizedEvent.stopImmediatePropagation();
      Router.consumeRouteReturnBackGuard?.();
      return;
    }
    this.lastBackHandledAt = now;

    normalizedEvent.preventDefault();
    normalizedEvent.stopPropagation();
    normalizedEvent.stopImmediatePropagation();

    if (Router.consumeRouteReturnBackGuard?.()) {
      return;
    }

    const currentScreen = Router.getCurrentScreen();
    const consumeResult = currentScreen?.consumeBackRequest?.();
    if (consumeResult) {
      if (consumeResult === "history") {
        return;
      }
      Router.suppressNextPopstate?.();
      return;
    }

    if (hasActiveModal()) {
      Router.suppressNextPopstate?.();
      return;
    }

    Router.back();
  },

  handleKey(event) {
    if (event?.target && !document.contains(event.target)) {
      return;
    }

    const normalizedEvent = buildNormalizedEvent(event);
    // VIDAA: while a native text field is being edited, OK/caret/Backspace keep
    // their native default and never reach screen handlers. Returns false on
    // other platforms and for all keys when no text field is being edited.
    if (Platform.handleTextInputKey(normalizedEvent)) {
      const identity = nativeTextKeyIdentity(normalizedEvent);
      this.nativeTextKeyIdentities.add(identity);
      this.activeKeyDownStartedAt.delete(identity);
      return;
    }

    if (hasActiveModal()) {
      return;
    }

    noteVidaaNavigationKeyDown(normalizedEvent.keyCode);
    const keyIdentity = this.getKeyIdentity(normalizedEvent);
    const isVidaa = Platform.isVidaa();
    const isArrowKey = normalizedEvent.keyCode >= 37 && normalizedEvent.keyCode <= 40;
    const isVidaaSelectKey = isVidaa && normalizedEvent.keyCode === VIDAA_SELECT_KEY_CODE;
    if (keyIdentity) {
      if (isVidaaSelectKey || (isVidaa && isArrowKey)) {
        // A lost keyup (overlay, app switch) would otherwise turn the next
        // single press into a repeat, so only count it as held while keydowns
        // keep arriving at auto-repeat pace.
        const now = Date.now();
        const lastKeyDownAt = Number(this.vidaaLastKeyDownAt.get(keyIdentity) || 0);
        const keyIsHeld =
          this.activeKeyDownStartedAt.has(keyIdentity) &&
          now - lastKeyDownAt < VIDAA_HELD_KEY_MAX_GAP_MS;
        this.vidaaLastKeyDownAt.set(keyIdentity, now);
        if (isArrowKey) {
          // Use the remote's key cycle when firmware omits KeyboardEvent.repeat.
          // Home can then apply its cadence while the scroll animation follows.
          normalizedEvent.repeat = keyIsHeld;
        } else if (keyIsHeld) {
          normalizedEvent.repeat = true;
        }
        if (!keyIsHeld) {
          this.activeKeyDownStartedAt.set(keyIdentity, { at: now, timeStamp: keyEventTime(event) });
        }
      } else if (!normalizedEvent.repeat || !this.activeKeyDownStartedAt.has(keyIdentity)) {
        this.activeKeyDownStartedAt.set(keyIdentity, {
          at: Date.now(),
          timeStamp: keyEventTime(event)
        });
      }
    }

    const overlay = this.overlayHandler;
    if (overlay?.isFocused?.() && overlay.handleKeyDown?.(normalizedEvent)) {
      normalizedEvent.preventDefault();
      normalizedEvent.stopPropagation();
      normalizedEvent.stopImmediatePropagation();
      return;
    }

    if (
      Platform.isBackEvent({
        target: normalizedEvent.target,
        key: normalizedEvent.key,
        code: normalizedEvent.code,
        keyName: normalizedEvent.keyName,
        keyCode: normalizedEvent.keyCode,
        originalKeyCode: normalizedEvent.originalKeyCode
      })
    ) {
      // Samsung TV delivers the mandatory Back key through keydown/keyup. A
      // held remote key can emit another keydown after the 250 ms timing
      // debounce, while the first Player -> Sources transition is still
      // mounting. Treat one keydown/keyup cycle as one Android-style Back
      // action; a later press is released first and therefore remains valid.
      // Samsung exposes the mandatory TV Back key through a few equivalent
      // DOM representations (10009, 461, Back, XF86Back). They are one
      // Android-style action, not separate keys. Canonicalize them before the
      // key-cycle latch so an alias change cannot navigate a second route.
      const backKeyIdentity = "back";
      if (this.activeBackKeyIdentities.has(backKeyIdentity)) {
        normalizedEvent.preventDefault();
        normalizedEvent.stopPropagation();
        normalizedEvent.stopImmediatePropagation();
        Router.consumeRouteReturnBackGuard?.();
        return;
      }
      this.activeBackKeyIdentities.add(backKeyIdentity);
      this.handleBack(event, normalizedEvent);
      return;
    }

    if (isVidaa && (isArrowKey || normalizedEvent.keyCode === VIDAA_SELECT_KEY_CODE)) {
      normalizedEvent.preventDefault();
      normalizedEvent.stopPropagation();
      normalizedEvent.stopImmediatePropagation();
      this.lastPointerFocusTarget = null;
      if (normalizedEvent.keyCode === VIDAA_SELECT_KEY_CODE && normalizedEvent.repeat) {
        return;
      }
    }

    const currentScreen = Router.getCurrentScreen();
    const isUp =
      normalizedEvent.keyCode === 38 ||
      String(normalizedEvent.key || "").toLowerCase() === "arrowup" ||
      String(normalizedEvent.keyName || "").toLowerCase() === "up";

    if (currentScreen?.onKeyDown) {
      let beforeFocused = null;
      if (isUp && this.overlayHandler?.isAvailable?.()) {
        beforeFocused =
          currentScreen.container?.querySelector?.(".focused") || document.activeElement || null;
      }
      let result;
      try {
        result = currentScreen.onKeyDown(normalizedEvent);
      } catch (error) {
        console.warn("Screen keydown handler failed", error);
      }
      if (result && typeof result.then === "function") {
        result.catch((error) => {
          console.warn("Screen keydown handler failed", error);
        });
      }
      if (isUp && beforeFocused && this.overlayHandler?.isAvailable?.() && !hasActiveModal()) {
        const afterFocused =
          currentScreen.container?.querySelector?.(".focused") || document.activeElement || null;
        if (afterFocused === beforeFocused && beforeFocused.isConnected !== false) {
          if (this.overlayHandler.focusFromContent?.(beforeFocused)) {
            normalizedEvent.preventDefault();
            normalizedEvent.stopPropagation();
          }
        }
      }
    }
  },

  handleKeyUp(event) {
    const normalizedEvent = buildNormalizedEvent(event);
    const nativeIdentity = nativeTextKeyIdentity(normalizedEvent);
    if (
      this.nativeTextKeyIdentities.delete(nativeIdentity) ||
      Platform.handleTextInputKey(normalizedEvent, { keyUp: true })
    ) {
      this.activeKeyDownStartedAt.delete(nativeIdentity);
      this.vidaaLastKeyDownAt.delete(nativeIdentity);
      normalizedEvent.stopPropagation();
      normalizedEvent.stopImmediatePropagation();
      return;
    }
    noteVidaaNavigationKeyUp(normalizedEvent.keyCode);
    const keyIdentity = this.getKeyIdentity(normalizedEvent);
    if (
      Platform.isBackEvent({
        target: normalizedEvent.target,
        key: normalizedEvent.key,
        code: normalizedEvent.code,
        keyName: normalizedEvent.keyName,
        keyCode: normalizedEvent.keyCode,
        originalKeyCode: normalizedEvent.originalKeyCode
      })
    ) {
      this.activeBackKeyIdentities.delete(keyIdentity || "back");
    }
    const isVidaa = Platform.isVidaa();
    if (event?.target && !document.contains(event.target) && !isVidaa) return;
    if (hasActiveModal()) {
      if (keyIdentity) {
        this.activeKeyDownStartedAt.delete(keyIdentity);
        this.vidaaLastKeyDownAt.delete(keyIdentity);
      }
      return;
    }

    if (keyIdentity) {
      const started = this.activeKeyDownStartedAt.get(keyIdentity);
      const releasedAt = keyEventTime(event);
      normalizedEvent.keyDownDurationMs = started
        ? Math.max(
            0,
            started.timeStamp && releasedAt
              ? releasedAt - started.timeStamp
              : Date.now() - started.at
          )
        : 0;
      this.activeKeyDownStartedAt.delete(keyIdentity);
      this.vidaaLastKeyDownAt.delete(keyIdentity);
    }

    const isArrowKey = normalizedEvent.keyCode >= 37 && normalizedEvent.keyCode <= 40;
    if (isVidaa && (isArrowKey || normalizedEvent.keyCode === VIDAA_SELECT_KEY_CODE)) {
      normalizedEvent.preventDefault();
      normalizedEvent.stopPropagation();
      normalizedEvent.stopImmediatePropagation();
      this.lastPointerFocusTarget = null;
    }

    if (this.overlayHandler?.isFocused?.()) {
      return;
    }

    const currentScreen = Router.getCurrentScreen();
    if (!currentScreen?.onKeyUp) {
      return;
    }
    Promise.resolve(currentScreen.onKeyUp(normalizedEvent)).catch((error) => {
      console.warn("Screen keyup handler failed", error);
    });
  },

  resetActiveKeys() {
    this.activeBackKeyIdentities.clear();
    this.activeKeyDownStartedAt.clear();
  },

  getKeyIdentity(event) {
    if (Platform.isBackEvent(event)) {
      return "back";
    }
    const keyCode = Number(event?.keyCode || event?.which || 0);
    if (keyCode) {
      return `code:${keyCode}`;
    }
    const key = String(event?.key || event?.code || event?.keyName || "").trim();
    return key ? `key:${key}` : "";
  },

  getPointerFocusable(event) {
    const target =
      event?.target?.closest?.(".focusable") ||
      event?.target?.closest?.(
        "button, [role='button'], a[href], input, textarea, select, [data-action], [data-action-id]"
      );
    if (!target || !(target instanceof HTMLElement) || !document.contains(target)) {
      return null;
    }
    if (
      target.disabled ||
      target.classList.contains("is-disabled") ||
      target.classList.contains("disabled") ||
      target.getAttribute("aria-disabled") === "true"
    ) {
      return null;
    }
    const rect = target.getBoundingClientRect?.();
    if (!rect || rect.width <= 0 || rect.height <= 0) {
      return null;
    }
    return target;
  },

  focusPointerTarget(target, event = null) {
    if (!target) {
      return false;
    }
    if (hasActiveModal() && !target.closest?.(".nuvio-dialog-backdrop")) {
      return false;
    }
    const currentScreen = Router.getCurrentScreen();
    const screenContainer =
      currentScreen?.container instanceof HTMLElement
        ? currentScreen.container
        : target.closest(".screen");
    if (screenContainer && !screenContainer.contains(target)) {
      return false;
    }

    const focusRoot = screenContainer || document;
    focusRoot.querySelectorAll?.(".focused")?.forEach((node) => {
      if (node !== target) {
        node.classList.remove("focused");
      }
    });
    target.classList.add("focused");
    focusWithoutScroll(target);
    currentScreen?.onPointerFocus?.(target, event);
    this.lastPointerFocusTarget = target;
    return true;
  },

  handlePointerMove(event) {
    if (!Platform.isWebOS() && !Platform.isVidaa()) {
      return;
    }
    this.pendingPointerMoveEvent = event;
    if (this.pointerMoveFrame) {
      return;
    }
    const run = () => {
      this.pointerMoveFrame = null;
      const pendingEvent = this.pendingPointerMoveEvent;
      this.pendingPointerMoveEvent = null;
      this.processPointerMove(pendingEvent);
    };
    if (typeof requestAnimationFrame === "function") {
      this.pointerMoveFrame = requestAnimationFrame(run);
    } else {
      this.pointerMoveFrame = setTimeout(run, 16);
    }
  },

  processPointerMove(event) {
    if (!Platform.isWebOS() && !Platform.isVidaa()) {
      return;
    }
    if (Platform.isVidaa()) {
      document.documentElement?.classList?.add("vidaa-pointer-active");
      document.body?.classList?.add("vidaa-pointer-active");
    }
    const currentScreen = Router.getCurrentScreen();
    currentScreen?.onPointerMove?.(event);
    const target = this.getPointerFocusable(event);
    const activeElement = document.activeElement;
    // Hover must not end an editing session while the Magic Remote travels
    // toward the system keyboard. Explicit clicks and D-pad navigation still
    // move focus through their existing handlers.
    if (
      activeElement !== target &&
      activeElement?.matches?.(
        "input:not([type]), input[type='text'], input[type='search'], input[type='email'], input[type='password'], input[type='url'], input[type='tel'], input[type='number'], textarea"
      ) &&
      !activeElement.disabled &&
      !activeElement.readOnly
    ) {
      return;
    }
    if (!target || target === this.lastPointerFocusTarget) {
      return;
    }
    if (hasActiveModal() && !target.closest?.(".nuvio-dialog-backdrop")) {
      return;
    }
    this.focusPointerTarget(target, event);
  },

  handlePointerClick(event) {
    if (!Platform.isWebOS() && !Platform.isVidaa()) {
      return;
    }
    const target = this.getPointerFocusable(event);
    const currentScreen = Router.getCurrentScreen();
    if (!target) {
      const handled = currentScreen?.onPointerSurfaceActivate?.(event?.target, event);
      if (handled && typeof handled.then === "function") {
        event?.preventDefault?.();
        event?.stopPropagation?.();
        event?.stopImmediatePropagation?.();
        handled.catch((error) => console.warn("Screen pointer surface handler failed", error));
      } else if (handled) {
        event?.preventDefault?.();
        event?.stopPropagation?.();
        event?.stopImmediatePropagation?.();
      }
      return;
    }
    if (hasActiveModal() && !target.closest?.(".nuvio-dialog-backdrop")) {
      return;
    }
    this.focusPointerTarget(target, event);
    if (hasActiveModal()) {
      return;
    }
    if (typeof currentScreen?.onPointerActivate !== "function") {
      return;
    }
    const handled = currentScreen.onPointerActivate(target, event);
    if (handled && typeof handled.then === "function") {
      event?.preventDefault?.();
      event?.stopPropagation?.();
      event?.stopImmediatePropagation?.();
      handled.catch((error) => console.warn("Screen pointer activation failed", error));
      return;
    }
    if (handled) {
      event?.preventDefault?.();
      event?.stopPropagation?.();
      event?.stopImmediatePropagation?.();
    }
  }
};
