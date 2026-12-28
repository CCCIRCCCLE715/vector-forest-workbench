// 收藏读取只启动安装包内固定的脚本，平台会话保留在本机 ego lite。
static inline NSInteger vfFavoriteResolvedPort(NSURL *url) {
    if (!url) return -1;
    if (url.port) return url.port.integerValue;
    if ([url.scheme caseInsensitiveCompare:@"https"] == NSOrderedSame) return 443;
    if ([url.scheme caseInsensitiveCompare:@"http"] == NSOrderedSame) return 80;
    return -1;
}

@interface FavoriteReader : NSObject <WKScriptMessageHandler>
@property (copy) NSURL *origin;
@property (copy) NSString *stopPath;
@end

@implementation FavoriteReader
- (BOOL)sameOrigin:(NSURL *)url {
    if (!url || !self.origin || !url.scheme || !url.host) return NO;
    return [url.scheme caseInsensitiveCompare:self.origin.scheme] == NSOrderedSame
        && [url.host caseInsensitiveCompare:self.origin.host] == NSOrderedSame
        && vfFavoriteResolvedPort(url) == vfFavoriteResolvedPort(self.origin);
}

- (BOOL)acceptsURL:(NSURL *)url {
    return [self sameOrigin:url] && [url.fragment hasPrefix:@"topics"];
}

- (void)send:(NSString *)payload to:(WKWebView *)view {
    dispatch_async(dispatch_get_main_queue(), ^{
        if (![self sameOrigin:view.URL]) return;
        [view callAsyncJavaScript:@"window.__vfFavorites?.(payload)" arguments:@{@"payload":payload}
                         inFrame:nil inContentWorld:WKContentWorld.pageWorld completionHandler:nil];
    });
}

- (void)userContentController:(WKUserContentController *)controller didReceiveScriptMessage:(WKScriptMessage *)message {
    WKWebView *view = message.webView;
    if (!message.frameInfo.isMainFrame || ![self acceptsURL:view.URL] ||
        ![message.body isKindOfClass:NSDictionary.class]) return;
    NSDictionary *request = message.body;
    if ([request[@"stop"] boolValue]) {
        if (self.stopPath) [NSData.data writeToFile:self.stopPath atomically:YES];
        return;
    }
    if (self.stopPath) { [self send:@"busy" to:view]; return; }
    NSString *exe = [NSHomeDirectory() stringByAppendingPathComponent:@".local/bin/ego-browser"];
    if (![NSFileManager.defaultManager isExecutableFileAtPath:exe]) { [self send:@"missing" to:view]; return; }
    NSString *account = request[@"accountId"];
    if (![account isKindOfClass:NSString.class] || ![[NSUUID alloc] initWithUUIDString:account]
        || ![request[@"known"] isKindOfClass:NSArray.class] || ![request[@"member"] isKindOfClass:NSString.class]) {
        [self send:@"error" to:view]; return;
    }

    NSMutableArray<NSString *> *platforms = [NSMutableArray array];
    if ([request[@"platforms"] isKindOfClass:NSArray.class]) {
        for (id item in (NSArray *)request[@"platforms"]) {
            if ([item isKindOfClass:NSString.class] && (
                [(NSString *)item isEqualToString:@"douyin"] ||
                [(NSString *)item isEqualToString:@"xiaohongshu"] ||
                [(NSString *)item isEqualToString:@"youtube"]
            )) {
                if (![platforms containsObject:item]) [platforms addObject:item];
            }
        }
    }
    if (!platforms.count) [platforms addObjectsFromArray:@[@"douyin", @"xiaohongshu"]];
    BOOL clearCache = [request[@"clearCache"] boolValue];
    BOOL skipThemeFilter = [request[@"skipThemeFilter"] boolValue];

    NSMutableArray<NSString *> *cnLabels = [NSMutableArray array];
    for (NSString *p in platforms) {
        if ([p isEqualToString:@"douyin"]) [cnLabels addObject:@"抖音"];
        else if ([p isEqualToString:@"xiaohongshu"]) [cnLabels addObject:@"小红书"];
        else if ([p isEqualToString:@"youtube"]) [cnLabels addObject:@"YouTube（赞过的视频与稍后观看）"];
    }
    NSString *platformNames = [cnLabels componentsJoinedByString:@"、"];
    self.stopPath = [NSTemporaryDirectory() stringByAppendingPathComponent:NSUUID.UUID.UUIDString];
    NSAlert *alert = [NSAlert new];
    alert.messageText = @"同步这台 Mac 的收藏夹？";
    alert.informativeText = [NSString stringWithFormat:@"请确认 ego lite 登录的是你的%@。符合条件的收藏（含小红书图文与视频）会以「%@」的名义加入团队参考视频库。", platformNames, request[@"member"]];
    [alert addButtonWithTitle:@"同步收藏"];
    [alert addButtonWithTitle:@"取消"];
    [alert beginSheetModalForWindow:view.window completionHandler:^(NSModalResponse response) {
        if (response != NSAlertFirstButtonReturn || ![self acceptsURL:view.URL]) {
            self.stopPath = nil;
            [self send:@"cancel" to:view];
            return;
        }
        NSDictionary *args = @{
            @"accountId": account,
            @"known": request[@"known"],
            @"repair": request[@"repair"] ?: @[],
            @"platforms": platforms,
            @"clearCache": @(clearCache),
            @"skipThemeFilter": @(skipThemeFilter),
            @"stopPath": self.stopPath,
        };
        dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
            [self read:args executable:exe view:view];
            dispatch_async(dispatch_get_main_queue(), ^{
                if ([NSFileManager.defaultManager fileExistsAtPath:self.stopPath])
                    [NSFileManager.defaultManager removeItemAtPath:self.stopPath error:nil];
                self.stopPath = nil;
            });
        });
    }];
}

- (void)read:(NSDictionary *)args executable:(NSString *)exe view:(WKWebView *)view {
    NSString *path = [NSBundle.mainBundle pathForResource:@"favorite-reader" ofType:@"js"];
    NSString *source = [NSString stringWithContentsOfFile:path encoding:NSUTF8StringEncoding error:nil];
    NSString *config = [[NSJSONSerialization dataWithJSONObject:args options:0 error:nil] base64EncodedStringWithOptions:0];
    NSString *program = [source stringByAppendingFormat:@"\nawait syncFavorites(JSON.parse(Buffer.from('%@','base64').toString()));",config];
    NSTask *task = [NSTask new];
    task.executableURL = [NSURL fileURLWithPath:exe];
    task.arguments = @[@"nodejs"];
    NSPipe *input = [NSPipe pipe], *output = [NSPipe pipe];
    task.standardInput = input;
    task.standardOutput = output;
    // ego-browser 2.2.1 把 nodejs 的 console.log 写到 stderr。只转发 VF: 数据行。
    task.standardError = output;
    if (!source || ![task launchAndReturnError:nil]) { [self send:@"error" to:view]; return; }
    NSError *writeError = nil;
    [input.fileHandleForWriting writeData:[program dataUsingEncoding:NSUTF8StringEncoding] error:&writeError];
    [input.fileHandleForWriting closeFile];
    NSMutableString *buffer = [NSMutableString string];
    BOOL receivedResult = NO;
    for (;;) {
        NSData *bytes = output.fileHandleForReading.availableData;
        if (!bytes.length) break;
        [buffer appendString:[[NSString alloc] initWithData:bytes encoding:NSISOLatin1StringEncoding]];
        NSRange end;
        while ((end = [buffer rangeOfString:@"\n"]).location != NSNotFound) {
            NSString *line = [buffer substringToIndex:end.location];
            if ([line hasPrefix:@"VF:"]) {
                receivedResult = YES;
                [self send:[line substringFromIndex:3] to:view];
            }
            [buffer deleteCharactersInRange:NSMakeRange(0, NSMaxRange(end))];
        }
    }
    [task waitUntilExit];
    if (task.terminationStatus != 0 || writeError || !receivedResult) [self send:@"error" to:view];
}
@end
