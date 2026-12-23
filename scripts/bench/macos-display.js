// Run with osascript -l JavaScript. It reads the local GUI session only.
ObjC.import("AppKit");
ObjC.import("CoreGraphics");

function run([pid, displayId]) {
  $.NSApplication.sharedApplication;
  const screens = $.NSScreen.screens;
  const displays = [];
  for (let i = 0; i < Number(screens.count); i++) {
    const screen = screens.objectAtIndex(i);
    const id = Number(ObjC.unwrap(screen.deviceDescription.objectForKey("NSScreenNumber")));
    const nativeRate = Number($.CGDisplayModeGetRefreshRate($.CGDisplayCopyDisplayMode(id)));
    const min = Number(screen.minimumRefreshInterval);
    const max = Number(screen.maximumRefreshInterval);
    const adaptive = nativeRate === 0 && min > 0 && max > min;
    displays.push({
      id, displayRefreshHz: nativeRate > 0 ? nativeRate : adaptive ? Number(screen.maximumFramesPerSecond) : null,
      displayAdaptiveProMotion: nativeRate > 0 ? false : adaptive ? true : null,
      devicePixelRatio: Number(screen.backingScaleFactor),
    });
  }
  let windowCount = null;
  if (Number(pid) > 0 && displays.length > 0) {
    // On-screen, excluding desktop elements. Keep normal application windows.
    const windows = ObjC.deepUnwrap(ObjC.castRefToObject($.CGWindowListCopyWindowInfo(17, 0)));
    if (Array.isArray(windows)) {
      windowCount = windows.filter((window) => window.kCGWindowOwnerPID === Number(pid) && window.kCGWindowLayer === 0).length;
    }
  }
  const selected = displayId ? displays.find(({ id }) => id === Number(displayId)) : displays.length === 1 ? displays[0] : null;
  return JSON.stringify({ selected, windowCount, availableDisplayIds: displays.map(({ id }) => id) });
}
