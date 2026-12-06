import { isRunningInExpoGo } from "expo";
import { hide, preventAutoHideAsync, setOptions } from "expo-splash-screen";
import { Platform } from "react-native";

const managesNativeSplash = Platform.OS === "android" && !isRunningInExpoGo();

if (managesNativeSplash) {
  void preventAutoHideAsync().catch(() => undefined);
  // Release directly to the ready screen instead of adding Expo's default fade.
  setOptions({ duration: 0 });
}

let releaseScheduled = false;

export function releaseAndroidLaunchSplashAfterLayout(): void {
  if (!managesNativeSplash || releaseScheduled) return;
  releaseScheduled = true;
  requestAnimationFrame(() => hide());
}
