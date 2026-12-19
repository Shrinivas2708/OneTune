import fs from "node:fs";
import path from "node:path";

const modulePath = path.join(
  process.cwd(),
  "node_modules/react-native-track-player/android/src/main/java/com/doublesymmetry/trackplayer/module/MusicModule.kt",
);

if (!fs.existsSync(modulePath)) {
  process.exit(0);
}

const original = fs.readFileSync(modulePath, "utf8");

// TurboModules reject @ReactMethod functions that return a value, and
// `fun x(...) = scope.launch { ... }` returns a Job. Rewrite each one to
// `fun x(...) { scope.launch { ... } }`, finding the end of the launch block
// by counting braces (string templates like "${a}" are balanced, so they count
// correctly). Already-patched files have no "= scope.launch" and are left alone.
const pattern = /\)\s*=\s*scope\.launch\s*\{/g;
let src = original;
let match;
let patchedCount = 0;
while ((match = pattern.exec(src)) !== null) {
  const openIdx = match.index + match[0].length - 1; // the "{" of scope.launch
  let depth = 0;
  let closeIdx = -1;
  for (let i = openIdx; i < src.length; i++) {
    if (src[i] === "{") depth++;
    else if (src[i] === "}" && --depth === 0) {
      closeIdx = i;
      break;
    }
  }
  if (closeIdx === -1) {
    console.error("[patch-track-player] unbalanced braces, not patching");
    process.exit(1);
  }
  src =
    src.slice(0, match.index) +
    ") {\n        scope.launch {" +
    src.slice(openIdx + 1, closeIdx + 1) +
    "\n    }" +
    src.slice(closeIdx + 1);
  pattern.lastIndex = match.index;
  patchedCount++;
}

// Newer React Native: Arguments.fromBundle() takes a non-null Bundle, but
// Track.originalItem is Bundle?. Resolve null for a missing item instead.
const nullableFromBundle =
  /Arguments\.fromBundle\(\s*(musicService\.tracks\[[^\]]+\]\.originalItem)\s*\)/g;
const beforeNullFix = src;
src = src.replace(nullableFromBundle, "$1?.let { Arguments.fromBundle(it) }");
if (src !== beforeNullFix) {
  patchedCount++;
  console.log("[patch-track-player] fixed nullable originalItem for fromBundle()");
}

if (patchedCount > 0) {
  fs.writeFileSync(modulePath, src);
  console.log(
    `[patch-track-player] applied TurboModule compatibility patch (${patchedCount} methods)`,
  );
}

const musicServicePath = path.join(
  process.cwd(),
  "node_modules/react-native-track-player/android/src/main/java/com/doublesymmetry/trackplayer/service/MusicService.kt",
);

if (fs.existsSync(musicServicePath)) {
  let musicService = fs.readFileSync(musicServicePath, "utf8");
  const legacyEmit =
    "reactNativeHost.reactInstanceManager.currentReactContext\n            ?.getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)";
  const bridgelessEmit =
    "reactContext\n            ?.getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)";

  if (musicService.includes(legacyEmit)) {
    musicService = musicService.replaceAll(legacyEmit, bridgelessEmit);
    fs.writeFileSync(musicServicePath, musicService);
    console.log(
      "[patch-track-player] fixed MusicService.emit() for New Architecture",
    );
  }
}
