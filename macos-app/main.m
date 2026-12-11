#import <Cocoa/Cocoa.h>
#import <WebKit/WebKit.h>
#import <arpa/inet.h>
#import <sys/socket.h>
#import <unistd.h>

@interface AppDelegate : NSObject <NSApplicationDelegate, WKUIDelegate, WKNavigationDelegate, WKScriptMessageHandler>
@property (strong) NSWindow *window;
@property (strong) WKWebView *webView;
@property (strong) NSTask *serverTask;
@property (strong) NSURL *targetURL;
@property (strong) NSDictionary<NSString *, NSString *> *bundledEnv;
@end

@implementation AppDelegate

- (NSDictionary<NSString *, NSString *> *)loadBundledEnv {
    NSMutableDictionary *result = [NSMutableDictionary dictionary];
    NSString *envPath = [[[NSBundle mainBundle] resourcePath] stringByAppendingPathComponent:@"app/.workbench.env"];
    NSString *content = [NSString stringWithContentsOfFile:envPath encoding:NSUTF8StringEncoding error:nil];
    if (!content) return result;
    for (NSString *rawLine in [content componentsSeparatedByCharactersInSet:[NSCharacterSet newlineCharacterSet]]) {
        NSString *line = [rawLine stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceAndNewlineCharacterSet]];
        if (line.length == 0 || [line hasPrefix:@"#"]) continue;
        NSRange eq = [line rangeOfString:@"="];
        if (eq.location == NSNotFound || eq.location == 0) continue;
        NSString *key = [[line substringToIndex:eq.location] stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceCharacterSet]];
        NSString *val = [[line substringFromIndex:eq.location + 1] stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceCharacterSet]];
        if (key.length > 0 && val.length > 0) result[key] = val;
    }
    return result;
}

- (instancetype)init {
    self = [super init];
    if (self) {
        self.bundledEnv = [self loadBundledEnv];
        NSString *envURL = NSProcessInfo.processInfo.environment[@"WORKBENCH_APP_URL"]
            ?: self.bundledEnv[@"WORKBENCH_APP_URL"]
            ?: @"http://127.0.0.1:4173";
        self.targetURL = [NSURL URLWithString:envURL] ?: [NSURL URLWithString:@"http://127.0.0.1:4173"];
    }
    return self;
}

- (BOOL)isPortOpen:(int)port {
    struct sockaddr_in addr;
    memset(&addr, 0, sizeof(addr));
    addr.sin_family = AF_INET;
    addr.sin_port = htons(port);
    addr.sin_addr.s_addr = inet_addr("127.0.0.1");
    int sock = socket(AF_INET, SOCK_STREAM, 0);
    if (sock < 0) return NO;
    int res = connect(sock, (struct sockaddr *)&addr, sizeof(addr));
    close(sock);
    return res == 0;
}

- (NSString *)detectSystemProxy {
    NSTask *task = [[NSTask alloc] init];
    task.executableURL = [NSURL fileURLWithPath:@"/usr/sbin/scutil"];
    task.arguments = @[@"--proxy"];
    NSPipe *pipe = [NSPipe pipe];
    task.standardOutput = pipe;
    if (![task launchAndReturnError:nil]) return nil;
    [task waitUntilExit];
    NSData *data = [[pipe fileHandleForReading] readDataToEndOfFile];
    NSString *out = [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding];
    if (!out) return nil;
    NSRegularExpression *enRe = [NSRegularExpression regularExpressionWithPattern:@"HTTPSEnable\\s*:\\s*1" options:0 error:nil];
    if ([enRe numberOfMatchesInString:out options:0 range:NSMakeRange(0, out.length)] == 0) return nil;
    NSRegularExpression *hostRe = [NSRegularExpression regularExpressionWithPattern:@"HTTPSProxy\\s*:\\s*(\\S+)" options:0 error:nil];
    NSRegularExpression *portRe = [NSRegularExpression regularExpressionWithPattern:@"HTTPSPort\\s*:\\s*(\\d+)" options:0 error:nil];
    NSTextCheckingResult *hm = [hostRe firstMatchInString:out options:0 range:NSMakeRange(0, out.length)];
    NSTextCheckingResult *pm = [portRe firstMatchInString:out options:0 range:NSMakeRange(0, out.length)];
    if (!hm || !pm) return nil;
    NSString *host = [out substringWithRange:[hm rangeAtIndex:1]];
    NSString *port = [out substringWithRange:[pm rangeAtIndex:1]];
    return [NSString stringWithFormat:@"http://%@:%@", host, port];
}

- (void)startLocalServerIfNeeded {
    NSString *host = self.targetURL.host;
    if (![host isEqualToString:@"127.0.0.1"] && ![host isEqualToString:@"localhost"]) return;
    int port = self.targetURL.port ? self.targetURL.port.intValue : 4173;
    if ([self isPortOpen:port]) return;

    NSFileManager *fm = [NSFileManager defaultManager];
    NSString *bundledAppDir = [[[NSBundle mainBundle] resourcePath] stringByAppendingPathComponent:@"app"];
    NSString *bundledServer = [bundledAppDir stringByAppendingPathComponent:@"server.mjs"];
    NSString *bundledNode = [[[NSBundle mainBundle] resourcePath] stringByAppendingPathComponent:@"bin/node"];
    NSString *devProjectDir = [[NSBundle mainBundle] objectForInfoDictionaryKey:@"WorkbenchProjectDir"];

    BOOL isStandalone = [fm fileExistsAtPath:bundledServer];
    NSString *workDir = isStandalone ? bundledAppDir : devProjectDir;
    if (!workDir || ![fm fileExistsAtPath:workDir]) return;

    NSMutableDictionary *env = [NSProcessInfo.processInfo.environment mutableCopy];
    env[@"PATH"] = [NSString stringWithFormat:@"%@:%@/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin",
        [[[NSBundle mainBundle] resourcePath] stringByAppendingPathComponent:@"bin"],
        NSHomeDirectory()];
    env[@"NODE_USE_ENV_PROXY"] = @"1";
    env[@"PORT"] = [NSString stringWithFormat:@"%d", port];

    if (isStandalone && !env[@"WORKBENCH_DATA"]) {
        NSString *supportDir = [NSHomeDirectory() stringByAppendingPathComponent:@"Library/Application Support/VectorForestWorkbench"];
        [fm createDirectoryAtPath:supportDir withIntermediateDirectories:YES attributes:nil error:nil];
        env[@"WORKBENCH_DATA"] = supportDir;
    }

    for (NSString *key in self.bundledEnv) {
        if (!env[key]) env[key] = self.bundledEnv[key];
    }

    if (!env[@"HTTPS_PROXY"] && !env[@"https_proxy"]) {
        NSString *proxy = [self detectSystemProxy];
        if (proxy) {
            env[@"HTTPS_PROXY"] = proxy;
            env[@"HTTP_PROXY"] = proxy;
        }
    }

    NSTask *task = [[NSTask alloc] init];
    task.currentDirectoryURL = [NSURL fileURLWithPath:workDir];
    if (isStandalone && [fm isExecutableFileAtPath:bundledNode]) {
        task.executableURL = [NSURL fileURLWithPath:bundledNode];
        task.arguments = @[@"server.mjs"];
    } else {
        task.executableURL = [NSURL fileURLWithPath:@"/usr/bin/env"];
        task.arguments = @[@"node", @"server.mjs"];
    }
    task.environment = env;
    [task launchAndReturnError:nil];
    self.serverTask = task;
}

- (void)loadWorkbenchWithAttempt:(int)attempt {
    int port = self.targetURL.port ? self.targetURL.port.intValue : 4173;
    if (attempt < 25 && ![self isPortOpen:port] && ([self.targetURL.host isEqualToString:@"127.0.0.1"] || [self.targetURL.host isEqualToString:@"localhost"])) {
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(0.3 * NSEC_PER_SEC)), dispatch_get_main_queue(), ^{
            [self loadWorkbenchWithAttempt:attempt + 1];
        });
        return;
    }
    [self.webView loadRequest:[NSURLRequest requestWithURL:self.targetURL]];
}

- (void)setupMenus {
    NSMenu *mainMenu = [[NSMenu alloc] init];

    NSMenuItem *appItem = [[NSMenuItem alloc] init];
    NSMenu *appMenu = [[NSMenu alloc] initWithTitle:@"向量森林工作台"];
    [appMenu addItemWithTitle:@"刷新工作台" action:@selector(reloadPage) keyEquivalent:@"r"];
    [appMenu addItemWithTitle:@"检查更新…" action:@selector(checkForUpdatesManual) keyEquivalent:@""];
    [appMenu addItem:[NSMenuItem separatorItem]];
    [appMenu addItemWithTitle:@"退出向量森林工作台" action:@selector(terminate:) keyEquivalent:@"q"];
    appItem.submenu = appMenu;
    [mainMenu addItem:appItem];

    NSMenuItem *editItem = [[NSMenuItem alloc] init];
    NSMenu *editMenu = [[NSMenu alloc] initWithTitle:@"编辑"];
    [editMenu addItemWithTitle:@"撤销" action:NSSelectorFromString(@"undo:") keyEquivalent:@"z"];
    [editMenu addItemWithTitle:@"重做" action:NSSelectorFromString(@"redo:") keyEquivalent:@"Z"];
    [editMenu addItem:[NSMenuItem separatorItem]];
    [editMenu addItemWithTitle:@"剪切" action:@selector(cut:) keyEquivalent:@"x"];
    [editMenu addItemWithTitle:@"拷贝" action:@selector(copy:) keyEquivalent:@"c"];
    [editMenu addItemWithTitle:@"粘贴" action:@selector(paste:) keyEquivalent:@"v"];
    [editMenu addItemWithTitle:@"全选" action:@selector(selectAll:) keyEquivalent:@"a"];
    editItem.submenu = editMenu;
    [mainMenu addItem:editItem];

    NSApp.mainMenu = mainMenu;
}

- (void)reloadPage {
    [self.webView reload];
}

- (void)checkForUpdatesManual {
    [self checkForUpdatesInteractive:YES];
}

- (void)checkForUpdatesInteractive:(BOOL)interactive {
    if (!self.targetURL) return;
    NSURL *releaseURL = [NSURL URLWithString:@"/api/app-release" relativeToURL:self.targetURL];
    if (!releaseURL) return;
    NSURLRequest *req = [NSURLRequest requestWithURL:releaseURL cachePolicy:NSURLRequestReloadIgnoringLocalCacheData timeoutInterval:8.0];
    [[[NSURLSession sharedSession] dataTaskWithRequest:req completionHandler:^(NSData *data, NSURLResponse *resp, NSError *err) {
        if (err || !data) {
            if (interactive) {
                dispatch_async(dispatch_get_main_queue(), ^{
                    NSAlert *alert = [[NSAlert alloc] init];
                    alert.messageText = @"暂时无法检查更新";
                    alert.informativeText = @"请检查网络连接后重试。";
                    [alert addButtonWithTitle:@"好的"];
                    [alert beginSheetModalForWindow:self.window completionHandler:nil];
                });
            }
            return;
        }
        NSDictionary *json = [NSJSONSerialization JSONObjectWithData:data options:0 error:nil];
        if (![json isKindOfClass:[NSDictionary class]]) return;
        NSString *latest = [json[@"version"] isKindOfClass:[NSString class]] ? json[@"version"] : @"";
        NSString *download = [json[@"downloadUrl"] isKindOfClass:[NSString class]] ? json[@"downloadUrl"] : @"";
        NSString *notes = [json[@"notes"] isKindOfClass:[NSString class]] ? json[@"notes"] : @"";
        NSString *current = [[NSBundle mainBundle] objectForInfoDictionaryKey:@"CFBundleShortVersionString"] ?: @"0.0.0";
        BOOL hasNewer = latest.length > 0 && ([latest compare:current options:NSNumericSearch] == NSOrderedDescending);
        if (!hasNewer) {
            if (interactive) {
                dispatch_async(dispatch_get_main_queue(), ^{
                    NSAlert *alert = [[NSAlert alloc] init];
                    alert.messageText = [NSString stringWithFormat:@"当前已是最新版本（v%@）", current];
                    [alert addButtonWithTitle:@"好的"];
                    [alert beginSheetModalForWindow:self.window completionHandler:nil];
                });
            }
            return;
        }
        NSURL *dlURL = [NSURL URLWithString:download];
        BOOL validDownload = dlURL && ([dlURL.scheme isEqualToString:@"https"] || [dlURL.scheme isEqualToString:@"http"]);
        if (!validDownload && !interactive) return;
        dispatch_async(dispatch_get_main_queue(), ^{
            NSAlert *alert = [[NSAlert alloc] init];
            alert.messageText = [NSString stringWithFormat:@"发现新版本 v%@（当前 v%@）", latest, current];
            alert.informativeText = notes.length ? notes : @"已发布新版本，点击立即下载安装更新。";
            if (validDownload) {
                [alert addButtonWithTitle:@"立即下载更新"];
                [alert addButtonWithTitle:@"稍后提醒"];
            } else {
                [alert addButtonWithTitle:@"知道了"];
            }
            [alert beginSheetModalForWindow:self.window completionHandler:^(NSModalResponse returnCode) {
                if (validDownload && returnCode == NSAlertFirstButtonReturn) {
                    [[NSWorkspace sharedWorkspace] openURL:dlURL];
                }
            }];
        });
    }] resume];
}

- (void)applicationDidFinishLaunching:(NSNotification *)notification {
    [self setupMenus];
    [self startLocalServerIfNeeded];

    NSRect visible = NSScreen.mainScreen ? NSScreen.mainScreen.visibleFrame : NSMakeRect(0, 0, 1440, 900);
    CGFloat width = MIN(1440, visible.size.width * 0.9);
    CGFloat height = MIN(920, visible.size.height * 0.9);
    NSRect frame = NSMakeRect(NSMidX(visible) - width / 2, NSMidY(visible) - height / 2, width, height);

    self.window = [[NSWindow alloc] initWithContentRect:frame
                                              styleMask:(NSWindowStyleMaskTitled | NSWindowStyleMaskClosable | NSWindowStyleMaskMiniaturizable | NSWindowStyleMaskResizable)
                                                backing:NSBackingStoreBuffered
                                                  defer:NO];
    self.window.title = @"向量森林 · 团队工作台";
    self.window.minSize = NSMakeSize(960, 640);

    WKWebViewConfiguration *config = [[WKWebViewConfiguration alloc] init];
    [config.preferences setValue:@YES forKey:@"developerExtrasEnabled"];
    [config.userContentController addScriptMessageHandler:self name:@"notify"];
    self.webView = [[WKWebView alloc] initWithFrame:self.window.contentView.bounds configuration:config];
    self.webView.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
    self.webView.UIDelegate = self;
    self.webView.navigationDelegate = self;
    [self.window.contentView addSubview:self.webView];

    [self.window makeKeyAndOrderFront:nil];
    [NSApp activateIgnoringOtherApps:YES];
    [self loadWorkbenchWithAttempt:0];
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(2.5 * NSEC_PER_SEC)), dispatch_get_main_queue(), ^{
        [self checkForUpdatesInteractive:NO];
    });
}

- (BOOL)applicationShouldTerminateAfterLastWindowClosed:(NSApplication *)sender {
    return YES;
}

- (void)applicationWillTerminate:(NSNotification *)notification {
    [self.serverTask terminate];
}

- (void)webView:(WKWebView *)webView didFailProvisionalNavigation:(WKNavigation *)navigation withError:(NSError *)error {
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(0.5 * NSEC_PER_SEC)), dispatch_get_main_queue(), ^{
        [self.webView loadRequest:[NSURLRequest requestWithURL:self.targetURL]];
    });
}

- (void)webView:(WKWebView *)webView runOpenPanelWithParameters:(WKOpenPanelParameters *)parameters initiatedByFrame:(WKFrameInfo *)frame completionHandler:(void (^)(NSArray<NSURL *> * _Nullable))completionHandler {
    NSOpenPanel *panel = [NSOpenPanel openPanel];
    panel.allowsMultipleSelection = parameters.allowsMultipleSelection;
    panel.canChooseDirectories = parameters.allowsDirectories;
    panel.canChooseFiles = YES;
    [panel beginSheetModalForWindow:self.window completionHandler:^(NSModalResponse result) {
        completionHandler(result == NSModalResponseOK ? panel.URLs : nil);
    }];
}

- (void)webView:(WKWebView *)webView runJavaScriptConfirmPanelWithMessage:(NSString *)message initiatedByFrame:(WKFrameInfo *)frame completionHandler:(void (^)(BOOL))completionHandler {
    NSAlert *alert = [[NSAlert alloc] init];
    alert.messageText = message;
    [alert addButtonWithTitle:@"确定"];
    [alert addButtonWithTitle:@"取消"];
    [alert beginSheetModalForWindow:self.window completionHandler:^(NSModalResponse returnCode) {
        completionHandler(returnCode == NSAlertFirstButtonReturn);
    }];
}

- (void)webView:(WKWebView *)webView runJavaScriptAlertPanelWithMessage:(NSString *)message initiatedByFrame:(WKFrameInfo *)frame completionHandler:(void (^)(void))completionHandler {
    NSAlert *alert = [[NSAlert alloc] init];
    alert.messageText = message;
    [alert addButtonWithTitle:@"好的"];
    [alert beginSheetModalForWindow:self.window completionHandler:^(NSModalResponse returnCode) {
        completionHandler();
    }];
}

- (WKWebView *)webView:(WKWebView *)webView createWebViewWithConfiguration:(WKWebViewConfiguration *)configuration forNavigationAction:(WKNavigationAction *)navigationAction windowFeatures:(WKWindowFeatures *)windowFeatures {
    if (navigationAction.request.URL) {
        [[NSWorkspace sharedWorkspace] openURL:navigationAction.request.URL];
    }
    return nil;
}

- (void)userContentController:(WKUserContentController *)userContentController didReceiveScriptMessage:(WKScriptMessage *)message {
    if (![message.name isEqualToString:@"notify"]) return;
    [NSApp requestUserAttention:NSInformationalRequest];
    NSDictionary *payload = [message.body isKindOfClass:[NSDictionary class]] ? message.body : @{};
    NSString *title = [payload[@"title"] isKindOfClass:[NSString class]] ? payload[@"title"] : @"有一条视频待审";
    NSString *body = [payload[@"body"] isKindOfClass:[NSString class]] ? payload[@"body"] : @"";
    NSString *script = [NSString stringWithFormat:@"display notification \"%@\" with title \"%@\"",
        [body stringByReplacingOccurrencesOfString:@"\"" withString:@"\\\""],
        [title stringByReplacingOccurrencesOfString:@"\"" withString:@"\\\""]];
    NSTask *task = [[NSTask alloc] init];
    task.executableURL = [NSURL fileURLWithPath:@"/usr/bin/osascript"];
    task.arguments = @[@"-e", script];
    [task launchAndReturnError:nil];
}

@end

int main(int argc, const char * argv[]) {
    @autoreleasepool {
        NSApplication *app = [NSApplication sharedApplication];
        [app setActivationPolicy:NSApplicationActivationPolicyRegular];
        AppDelegate *delegate = [[AppDelegate alloc] init];
        app.delegate = delegate;
        [app run];
    }
    return 0;
}
