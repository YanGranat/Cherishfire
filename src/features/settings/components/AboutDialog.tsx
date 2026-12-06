/** @jsxImportSource nativewind */
import { Linking, View, Text } from "react-native";
import Constants from "expo-constants";
import { useTranslation } from "react-i18next";
import { Dialog } from "@/components/ui/Dialog";
import {
  useVisualColorScheme,
  useVisualEffectiveMode,
} from "@/components/ScreenPreferencesBoundary";
import { getAccentScheme, lightTheme, darkTheme } from "@/theme/colors";
interface AboutDialogProps {
  visible: boolean;
  onClose: () => void;
}
const REPOSITORY_URL = "https://github.com/YanGranat/Cherishfire";
const ACTION_TEXT_STYLE = {
  fontSize: 13.5,
  lineHeight: 19,
  fontWeight: "600",
} as const;

function relativeLuminance(hex: string): number {
  const linearize = (offset: number) => {
    const channel = Number.parseInt(hex.slice(offset, offset + 2), 16) / 255;
    return channel <= 0.04045
      ? channel / 12.92
      : ((channel + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * linearize(1) + 0.7152 * linearize(3) + 0.0722 * linearize(5);
}

function linkColor(
  accent: string,
  palette: Pick<typeof darkTheme | typeof lightTheme, "menuSurface" | "primary">,
): string {
  const accentLuminance = relativeLuminance(accent);
  const surfaceLuminance = relativeLuminance(palette.menuSurface);
  const lighter = Math.max(accentLuminance, surfaceLuminance);
  const darker = Math.min(accentLuminance, surfaceLuminance);
  // Keep the link visible when the accent is close to the dialog surface.
  return (lighter + 0.05) / (darker + 0.05) < 2 ? palette.primary : accent;
}

function openRepository() {
  void Linking.openURL(REPOSITORY_URL).catch(() => {
    console.warn("Unable to open the project repository");
  });
}

export function AboutDialog({ visible, onClose }: AboutDialogProps) {
  const { t } = useTranslation();
  const colorScheme = useVisualColorScheme();
  const effectiveMode = useVisualEffectiveMode();
  const isDarkTheme = effectiveMode === "dark";
  const palette = isDarkTheme ? darkTheme : lightTheme;
  const githubColor = linkColor(getAccentScheme(colorScheme).base, palette);
  const appVersion = Constants.expoConfig?.version ?? "1.5.131";
  return (
    <Dialog
      visible={visible}
      title={t("about.title")}
      variant="about"
      titleStyle={{
        fontSize: 20,
        lineHeight: 26,
        fontWeight: "400",
        marginBottom: 16,
      }}
      contentBackgroundColor={palette.menuSurface}
      actionsContainerStyle={{
        width: "100%",
        justifyContent: "space-between",
      }}
      actionButtonStyle={{
        paddingStart: 0,
        paddingEnd: 0,
      }}
      actions={[
        {
          label: "GitHub",
          onPress: openRepository,
          accessibilityRole: "link",
          buttonStyle: { minWidth: 44, alignItems: "flex-start" },
          textStyle: { ...ACTION_TEXT_STYLE, color: githubColor },
        },
        {
          label: t("about.close"),
          onPress: onClose,
          role: "cancel",
          tone: "muted",
          buttonStyle: { marginStart: "auto", paddingEnd: 12 },
          textStyle: ACTION_TEXT_STYLE,
        },
      ]}
    >
      <View>
        <Text className="text-base mb-sm" style={{ color: palette.muted }}>
          {t("about.description")}
        </Text>
        <Text className="text-sm" style={{ color: palette.muted }}>
          {t("about.version", { version: appVersion })}
        </Text>
      </View>
    </Dialog>
  );
}
