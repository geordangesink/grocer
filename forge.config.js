const path = require('node:path')

module.exports = {
  packagerConfig: {
    appBundleId: 'com.realpainpoints.grocer',
    icon: path.join(__dirname, 'assets', 'grocer'),
    osxSign: {
      identity: '-',
      identityValidation: false,
      preAutoEntitlements: false,
      preEmbedProvisioningProfile: false,
      optionsForFile: () => ({ hardenedRuntime: false, timestamp: 'none', entitlements: [] })
    },
    ignore: [
      /^\/(?:docs|test|test-fixtures|\.dist|\.git)(?:\/|$)/,
      /^\/(?:README\.md|forge\.config\.js|package-lock\.json|\.gitignore)$/
    ]
  }
}
