const { AndroidConfig, withAndroidStyles } = require("expo/config-plugins");

module.exports = function withAndroidLauncherSplash(config) {
  return withAndroidStyles(config, (stylesConfig) => {
    // Keep AndroidX's pre-Android 12 artwork; Android 12+ uses the launcher icon.
    stylesConfig.modResults = AndroidConfig.Styles.assignStylesValue(
      stylesConfig.modResults,
      {
        add: true,
        parent: { name: "Theme.App.SplashScreen", parent: "Theme.SplashScreen" },
        name: "android:windowSplashScreenAnimatedIcon",
        value: "@null",
      },
    );
    return stylesConfig;
  });
};
