import { useMemo } from "react";
import { useNavigation } from "@react-navigation/native";
import type { HabitMutationOptions } from "@/stores/habit-store";

/**
 * A focused screen already reports its own action failure. After it leaves,
 * the store publishes instead, without clearing any unrelated failure.
 */
export function useScreenOwnedHabitErrors(): HabitMutationOptions {
  const navigation = useNavigation();
  return useMemo(() => ({
    shouldPublishError: () => !navigation.isFocused(),
  }), [navigation]);
}
