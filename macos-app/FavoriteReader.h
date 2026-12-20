// 收藏读取只启动安装包内固定的脚本，平台会话保留在本机 ego lite。
@interface FavoriteReader : NSObject <WKScriptMessageHandler>
@property (copy) NSURL *origin;
@property (copy) NSString *stopPath;
@end

@implementation FavoriteReader
- (BOOL)acceptsURL:(NSURL *)url {
    return [url.scheme isEqual:self.origin.scheme] && [url.host isEqual:self.origin.host]
        && [url.port isEqual:self.origin.port] && [url.fragment hasPrefix:@"topics"];
}

- (void)send:(NSString *)payload to:(WKWebView *)view {
    dispatch_async(dispatch_get_main_queue(), ^{
        NSURL *url = view.URL;
        if (![url.scheme isEqual:self.origin.scheme] || ![url.host isEqual:self.origin.host] || ![url.port isEqual:self.origin.port]) return;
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
    self.stopPath = [NSTemporaryDirectory() stringByAppendingPathComponent:NSUUID.UUID.UUIDString];
    NSAlert *alert = [NSAlert new];
    alert.messageText = @"同步这台 Mac 的视频收藏？";
    alert.informativeText = [NSString stringWithFormat:@"请确认 ego lite 登录的是你的小红书和抖音。符合日期与主题的收藏会以「%@」的名义加入团队参考视频，所有成员可见。", request[@"member"]];
    [alert addButtonWithTitle:@"同步收藏"];
    [alert addButtonWithTitle:@"取消"];
    [alert beginSheetModalForWindow:view.window completionHandler:^(NSModalResponse response) {
        if (response != NSAlertFirstButtonReturn || ![self acceptsURL:view.URL]) {
            self.stopPath = nil;
            [self send:@"cancel" to:view];
            return;
        }
        NSDictionary *args = @{@"accountId":account, @"known":request[@"known"], @"repair":request[@"repair"] ?: @[], @"stopPath":self.stopPath};
        dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED,0), ^{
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
