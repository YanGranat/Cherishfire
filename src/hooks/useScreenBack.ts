import { useCallback } from "react";
import { useNavigation } from "@react-navigation/native";
import { useRouter } from "expo-router";

/** Ignore callbacks from a screen that is no longer the visible source. */
export function useScreenBack() {
  const router = useRouter();
  const navigation = useNavigation();
  return useCallback(() => {
    if (navigation.isFocused()) router.back();
  }, [navigation, router]);
}
