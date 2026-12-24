#import <Cocoa/Cocoa.h>
#import <WebKit/WebKit.h>

@interface WorkbenchStatusBarController : NSObject
@property (strong, readonly) NSStatusItem *statusItem;
@property (weak) NSWindow *window;
@property (weak) WKWebView *webView;
@property (weak) id reloadTarget;
@property SEL reloadAction;
@property (weak) id updateTarget;
@property SEL updateAction;

+ (NSImage *)statusBarTemplateIcon;

- (instancetype)initWithWindow:(NSWindow *)window
                       webView:(WKWebView *)webView
                  reloadTarget:(id)reloadTarget
                  reloadAction:(SEL)reloadAction
                  updateTarget:(id)updateTarget
                  updateAction:(SEL)updateAction;

- (void)openWorkbench:(id)sender;
- (void)openSettings:(id)sender;
- (void)reloadWorkbench:(id)sender;
- (void)checkForUpdates:(id)sender;
- (void)quitWorkbench:(id)sender;
@end

@implementation WorkbenchStatusBarController

+ (NSImage *)statusBarTemplateIcon {
    NSSize iconSize = NSMakeSize(18.0, 18.0);
    NSImage *image = [NSImage imageWithSize:iconSize flipped:YES drawingHandler:^BOOL(NSRect dstRect) {
        [[NSColor blackColor] setFill];
        [[NSColor blackColor] setStroke];

        // 向量森林新版三圆实心树枝剪影（去除外框底色，18x18pt 矢量单色模板）
        NSBezierPath *topNode = [NSBezierPath bezierPathWithOvalInRect:NSMakeRect(9.94 - 2.60, 3.90 - 2.60, 5.20, 5.20)];
        [topNode fill];

        NSBezierPath *leftNode = [NSBezierPath bezierPathWithOvalInRect:NSMakeRect(4.03 - 2.64, 8.73 - 2.64, 5.28, 5.28)];
        [leftNode fill];

        NSBezierPath *rightNode = [NSBezierPath bezierPathWithOvalInRect:NSMakeRect(13.97 - 2.64, 8.55 - 2.64, 5.28, 5.28)];
        [rightNode fill];

        NSBezierPath *trunk = [NSBezierPath bezierPath];
        trunk.lineWidth = 1.72;
        trunk.lineCapStyle = NSLineCapStyleRound;
        trunk.lineJoinStyle = NSLineJoinStyleRound;
        [trunk moveToPoint:NSMakePoint(7.97, 15.88)];
        [trunk lineToPoint:NSMakePoint(7.97, 13.20)];
        [trunk curveToPoint:NSMakePoint(9.94, 3.90)
              controlPoint1:NSMakePoint(8.04, 10.55)
              controlPoint2:NSMakePoint(9.64, 7.65)];
        [trunk stroke];

        NSBezierPath *leftBranch = [NSBezierPath bezierPath];
        leftBranch.lineWidth = 1.54;
        leftBranch.lineCapStyle = NSLineCapStyleRound;
        leftBranch.lineJoinStyle = NSLineJoinStyleRound;
        [leftBranch moveToPoint:NSMakePoint(7.97, 13.30)];
        [leftBranch curveToPoint:NSMakePoint(4.03, 8.73)
                   controlPoint1:NSMakePoint(7.62, 11.48)
                   controlPoint2:NSMakePoint(5.94, 10.24)];
        [leftBranch stroke];

        NSBezierPath *rightBranch = [NSBezierPath bezierPath];
        rightBranch.lineWidth = 1.54;
        rightBranch.lineCapStyle = NSLineCapStyleRound;
        rightBranch.lineJoinStyle = NSLineJoinStyleRound;
        [rightBranch moveToPoint:NSMakePoint(8.62, 11.28)];
        [rightBranch curveToPoint:NSMakePoint(13.97, 8.55)
                    controlPoint1:NSMakePoint(9.88, 10.18)
                    controlPoint2:NSMakePoint(11.68, 9.40)];
        [rightBranch stroke];

        return YES;
    }];
    [image setTemplate:YES];
    image.accessibilityDescription = @"向量森林工作台";
    return image;
}

- (instancetype)initWithWindow:(NSWindow *)window
                       webView:(WKWebView *)webView
                  reloadTarget:(id)reloadTarget
                  reloadAction:(SEL)reloadAction
                  updateTarget:(id)updateTarget
                  updateAction:(SEL)updateAction {
    self = [super init];
    if (self) {
        _window = window;
        _webView = webView;
        _reloadTarget = reloadTarget;
        _reloadAction = reloadAction;
        _updateTarget = updateTarget;
        _updateAction = updateAction;
        [self setupStatusItem];
    }
    return self;
}

- (void)setupStatusItem {
    _statusItem = [[NSStatusBar systemStatusBar] statusItemWithLength:NSSquareStatusItemLength];
    NSStatusBarButton *button = _statusItem.button;
    if (button) {
        button.image = [WorkbenchStatusBarController statusBarTemplateIcon];
        button.imagePosition = NSImageOnly;
        button.toolTip = @"向量森林工作台";
    }

    NSMenu *menu = [[NSMenu alloc] initWithTitle:@"向量森林工作台"];

    NSMenuItem *openItem = [[NSMenuItem alloc] initWithTitle:@"打开工作台" action:@selector(openWorkbench:) keyEquivalent:@""];
    openItem.target = self;
    [menu addItem:openItem];

    [menu addItem:[NSMenuItem separatorItem]];

    NSMenuItem *settingsItem = [[NSMenuItem alloc] initWithTitle:@"设置" action:@selector(openSettings:) keyEquivalent:@""];
    settingsItem.target = self;
    [menu addItem:settingsItem];

    NSMenuItem *reloadItem = [[NSMenuItem alloc] initWithTitle:@"刷新工作台" action:@selector(reloadWorkbench:) keyEquivalent:@""];
    reloadItem.target = self;
    [menu addItem:reloadItem];

    NSMenuItem *updateItem = [[NSMenuItem alloc] initWithTitle:@"检查更新…" action:@selector(checkForUpdates:) keyEquivalent:@""];
    updateItem.target = self;
    [menu addItem:updateItem];

    [menu addItem:[NSMenuItem separatorItem]];

    NSMenuItem *quitItem = [[NSMenuItem alloc] initWithTitle:@"退出工作台" action:@selector(quitWorkbench:) keyEquivalent:@""];
    quitItem.target = self;
    [menu addItem:quitItem];

    _statusItem.menu = menu;
}

- (void)activateWindow {
    if (NSApp.hidden) {
        [NSApp unhide:nil];
    }
    NSWindow *win = self.window;
    if (win) {
        if (win.miniaturized) {
            [win deminiaturize:nil];
        }
        [NSApp activateIgnoringOtherApps:YES];
        [win makeKeyAndOrderFront:nil];
    } else {
        [NSApp activateIgnoringOtherApps:YES];
    }
}

- (void)openWorkbench:(id)sender {
    [self activateWindow];
}

- (void)triggerFrontendSettingsWithRetry:(int)remaining {
    WKWebView *wv = self.webView;
    if (!wv) return;
    NSString *js = @"(function(){"
        "if (document.readyState !== 'complete') return false;"
        "window.dispatchEvent(new CustomEvent('workbench:open-settings'));"
        "if (!document.querySelector('.account-dialog')) {"
        "  var btn = document.querySelector('.sidebar .account-trigger, .mobile-account-pill');"
        "  if (btn) btn.click();"
        "}"
        "return true;"
    "})();";
    [wv evaluateJavaScript:js completionHandler:^(id result, NSError *error) {
        BOOL ready = [result respondsToSelector:@selector(boolValue)] && [result boolValue];
        if (!ready && remaining > 0) {
            dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(0.35 * NSEC_PER_SEC)), dispatch_get_main_queue(), ^{
                [self triggerFrontendSettingsWithRetry:remaining - 1];
            });
        }
    }];
}

- (void)openSettings:(id)sender {
    [self activateWindow];
    [self triggerFrontendSettingsWithRetry:8];
}

- (void)reloadWorkbench:(id)sender {
    [self activateWindow];
    id target = self.reloadTarget;
    SEL action = self.reloadAction;
    if (target && action && [target respondsToSelector:action]) {
        [NSApp sendAction:action to:target from:sender];
    }
}

- (void)checkForUpdates:(id)sender {
    [self activateWindow];
    id target = self.updateTarget;
    SEL action = self.updateAction;
    if (target && action && [target respondsToSelector:action]) {
        [NSApp sendAction:action to:target from:sender];
    }
}

- (void)quitWorkbench:(id)sender {
    [NSApp terminate:sender];
}

@end
