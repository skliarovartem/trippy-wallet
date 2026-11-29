// electron-builder afterPack hook: ad-hoc code-sign the macOS app.
// No Apple Developer account needed. macOS refuses to show notifications from a completely
// unsigned app; an ad-hoc signature ("-") is enough for the notification center to accept it.
const { execSync } = require('child_process');
const path = require('path');

exports.default = async function afterPack(context) {
  if (context.electronPlatformName !== 'darwin') return;
  const appName = context.packager.appInfo.productFilename;
  const appPath = path.join(context.appOutDir, `${appName}.app`);
  console.log(`  • ad-hoc signing ${appPath}`);
  execSync(`codesign --force --deep --sign - "${appPath}"`, { stdio: 'inherit' });
  execSync(`codesign --verify --deep --strict "${appPath}"`, { stdio: 'inherit' });
  console.log('  • ad-hoc signature verified');
};
