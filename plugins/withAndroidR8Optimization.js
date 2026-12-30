const { withAppBuildGradle } = require('@expo/config-plugins');

module.exports = function withAndroidR8Optimization(config) {
  return withAppBuildGradle(config, (config) => {
    if (config.modResults.language !== 'groovy') {
      throw new Error(
        '[withAndroidR8Optimization] Unsupported Gradle language'
      );
    }

    const original = 'getDefaultProguardFile("proguard-android.txt")';
    const optimized = 'getDefaultProguardFile("proguard-android-optimize.txt")';

    const contents = config.modResults.contents;

    if (contents.includes(original)) {
      config.modResults.contents = contents.replace(
        original,
        optimized
      );
    } else if (!contents.includes(optimized)) {
      throw new Error(
        '[withAndroidR8Optimization] ProGuard configuration not found'
      );
    }

    return config;
  });
};
