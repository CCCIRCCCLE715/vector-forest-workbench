// 原帖信息和播放共用本机固定脚本入口，不传递登录凭据。
static inline NSInteger vfTopicResolvedPort(NSURL *url) {
    if (!url) return -1;
    if (url.port) return url.port.integerValue;
    if ([url.scheme caseInsensitiveCompare:@"https"] == NSOrderedSame) return 443;
    if ([url.scheme caseInsensitiveCompare:@"http"] == NSOrderedSame) return 80;
    return -1;
}

@interface InstagramReader : NSObject <WKScriptMessageHandlerWithReply>
@property (copy) NSURL *origin;
@end

@implementation InstagramReader
- (BOOL)sameOrigin:(NSURL *)url {
    if (!url || !self.origin || !url.scheme || !url.host) return NO;
    return [url.scheme caseInsensitiveCompare:self.origin.scheme] == NSOrderedSame
        && [url.host caseInsensitiveCompare:self.origin.host] == NSOrderedSame
        && vfTopicResolvedPort(url) == vfTopicResolvedPort(self.origin);
}

- (void)userContentController:(WKUserContentController *)controller
      didReceiveScriptMessage:(WKScriptMessage *)message
                 replyHandler:(void (^)(id, NSString *))reply {
    NSURL *url = message.webView.URL;
    BOOL playback = [message.name isEqual:@"topicPlayback"];
    NSString *code = playback ? nil : message.body;
    if (!message.frameInfo.isMainFrame || ![self sameOrigin:url]) {
        reply(nil, @"请在工作台中打开选题");
        return;
    }
    NSString *input = nil;
    if (playback) {
        if (![url.fragment hasPrefix:@"topics"] || ![message.body isKindOfClass:NSDictionary.class] ||
            ![NSJSONSerialization isValidJSONObject:message.body]) {
            reply(nil, @"请在选题中台打开视频");
            return;
        }
        NSData *json = [NSJSONSerialization dataWithJSONObject:message.body options:0 error:nil];
        if (json.length > 8192) { reply(nil, @"原帖链接太长"); return; }
        input = [json base64EncodedStringWithOptions:0];
    } else if (
        ![code isKindOfClass:NSString.class] || code.length < 5 || code.length > 24 ||
        [code rangeOfString:@"[^A-Za-z0-9_-]" options:NSRegularExpressionSearch].location != NSNotFound) {
        reply(nil, @"无效的 Instagram 原帖请求");
        return;
    }
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
        NSString *path = [NSBundle.mainBundle pathForResource:(playback ? @"topic-reader" : @"instagram-reader") ofType:@"js"];
        NSString *script = [NSString stringWithContentsOfFile:path encoding:NSUTF8StringEncoding error:nil];
        NSString *program = playback
            ? [script stringByAppendingFormat:@"\nawait playTopic(JSON.parse(Buffer.from('%@','base64').toString()));",input]
            : [script stringByAppendingFormat:@"\nawait collectInstagram('%@');",code];
        NSTask *task = [NSTask new];
        task.executableURL = [NSURL fileURLWithPath:[NSHomeDirectory() stringByAppendingPathComponent:@".local/bin/ego-browser"]];
        task.arguments = @[@"nodejs"];
        NSPipe *input = [NSPipe pipe], *output = [NSPipe pipe];
        task.standardInput = input;
        task.standardOutput = output;
        task.standardError = output;
        if (!script || ![task launchAndReturnError:nil]) {
            dispatch_async(dispatch_get_main_queue(), ^{reply(nil, @"请先安装并打开 ego lite，再重新读取原帖");});
            return;
        }
        [input.fileHandleForWriting writeData:[program dataUsingEncoding:NSUTF8StringEncoding] error:nil];
        [input.fileHandleForWriting closeFile];
        NSData *bytes = [output.fileHandleForReading readDataToEndOfFile];
        [task waitUntilExit];
        NSString *out = [[NSString alloc] initWithData:bytes encoding:NSUTF8StringEncoding];
        NSDictionary *post = nil;
        NSString *prefix = playback ? @"VFMEDIA:" : @"VFPOST:";
        for (NSString *line in [out componentsSeparatedByString:@"\n"]) {
            if (![line hasPrefix:prefix]) continue;
            NSData *json = [[line substringFromIndex:prefix.length] dataUsingEncoding:NSUTF8StringEncoding];
            post = [NSJSONSerialization JSONObjectWithData:json options:0 error:nil];
            break;
        }
        dispatch_async(dispatch_get_main_queue(), ^{
            if (playback) {
                if (post) reply(post, nil);
                else reply(nil, @"读取视频超时或中断，请确认 ego lite 能打开原帖。");
            } else if ([post[@"code"] isEqual:code]) reply(post, nil);
            else reply(nil, @"链接已保留。请在 ego lite 确认 Instagram 原帖能打开，再点重新读取。");
        });
    });
}
@end
