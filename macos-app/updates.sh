# Sourced only for --remote team builds. The private key stays in the release Mac's Keychain.
UPDATE_ACCOUNT="${WORKBENCH_SPARKLE_ACCOUNT:?Set the local Sparkle signing account}"
UPDATE_KEY="${WORKBENCH_SPARKLE_PUBLIC_KEY:?Set the public verification key for this release}"
SPARKLE="$REMOTE_DIR/tools"
prepare_updates() {
  local archive="$SCRIPT_DIR/release/Sparkle-2.11.0.tar.xz"
  local digest=34940e60a4f8a0b1c3bcbb8a6ecc15a0708b55d0b667e9a3bfc732df354bb89e
  if [ ! -f "$archive" ]; then
    curl -fsSL -H 'Accept: application/octet-stream' https://api.github.com/repos/sparkle-project/Sparkle/releases/assets/875750246 -o "$REMOTE_DIR/sparkle.tar.xz"
    echo "$digest  $REMOTE_DIR/sparkle.tar.xz" | shasum -a 256 -c -
    mv "$REMOTE_DIR/sparkle.tar.xz" "$archive"
  fi
  echo "$digest  $archive" | shasum -a 256 -c -
  mkdir "$SPARKLE" "$APP_BUNDLE/Contents/Frameworks"
  tar -xf "$archive" -C "$SPARKLE" Sparkle.framework bin LICENSE
  if [ "$("$SPARKLE/bin/generate_keys" --account "$UPDATE_ACCOUNT" -p)" != "$UPDATE_KEY" ]; then
    echo '缺少团队更新签名密钥，必须在原发布 Mac 上使用相同的钥匙串签名。' >&2
    exit 1
  fi
  ditto "$SPARKLE/Sparkle.framework" "$APP_BUNDLE/Contents/Frameworks/Sparkle.framework"
  cp "$SPARKLE/LICENSE" "$APP_BUNDLE/Contents/Resources/Sparkle-LICENSE.txt"
  UPDATE_ARGS=(-DWORKBENCH_SPARKLE -F "$SPARKLE" -framework Sparkle -Wl,-rpath,@executable_path/../Frameworks)
  UPDATE_BASE="${1%/}/downloads"
  local plist="$APP_BUNDLE/Contents/Info.plist"
  plutil -insert CFBundleDevelopmentRegion -string zh_CN "$plist"
  plutil -insert CFBundleLocalizations -json '["zh_CN"]' "$plist"
  plutil -insert CFBundleAllowMixedLocalizations -bool YES "$plist"
  plutil -insert SUFeedURL -string "$UPDATE_BASE/workbench-macos.xml" "$plist"
  plutil -insert SUPublicEDKey -string "$UPDATE_KEY" "$plist"
  for key in SUEnableAutomaticChecks SUAutomaticallyUpdate SUVerifyUpdateBeforeExtraction SURequireSignedFeed SURequireFeedBundleIdentifier; do
    plutil -insert "$key" -bool YES "$plist"
  done
  plutil -insert SUSignedFeedFailureExpirationInterval -integer 0 "$plist"
  plutil -insert SUScheduledCheckInterval -integer 3600 "$plist"
}

sign_updates() {
  local name="workbench-macos-$APP_VERSION.zip"
  local feed="$REMOTE_DIR/workbench-macos.xml"
  local sign="$SPARKLE/bin/sign_update"
  local signature
  ditto -c -k --keepParent --sequesterRsrc "$APP_BUNDLE" "$REMOTE_DIR/$name"
  signature="$("$sign" --account "$UPDATE_ACCOUNT" -p "$REMOTE_DIR/$name")"
  "$sign" --account "$UPDATE_ACCOUNT" --verify "$REMOTE_DIR/$name" "$signature"
  cat > "$feed" <<XML
<?xml version="1.0" encoding="utf-8"?>
<rss version="2.0" xmlns:sparkle="http://www.andymatuschak.org/xml-namespaces/sparkle">
  <channel>
    <title>向量森林工作台</title>
    <sparkle:bundleIdentifier>com.vectorforest.workbench</sparkle:bundleIdentifier>
    <item>
      <title>向量森林工作台 $APP_VERSION</title>
      <sparkle:version>$APP_VERSION</sparkle:version>
      <sparkle:shortVersionString>$APP_VERSION</sparkle:shortVersionString>
      <sparkle:minimumSystemVersion>12.0</sparkle:minimumSystemVersion>
      <enclosure url="$UPDATE_BASE/$name" length="$(stat -f %z "$REMOTE_DIR/$name")" type="application/octet-stream" sparkle:edSignature="$signature"/>
    </item>
  </channel>
</rss>
XML
  "$sign" --account "$UPDATE_ACCOUNT" "$feed"
  "$sign" --account "$UPDATE_ACCOUNT" --verify "$feed"
  echo "Signed updates: $feed, $REMOTE_DIR/$name"
}
