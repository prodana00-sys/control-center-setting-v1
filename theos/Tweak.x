// Skeleton for a jailbroken environment. NOT TESTED. jinsb does not load it.
#import <UIKit/UIKit.h>
#import <objc/runtime.h>

static NSString *const kDomain = @"com.example.cccorners";
static char kOriginal;

static id Pref(NSString *key) {
    return CFBridgingRelease(CFPreferencesCopyAppValue((__bridge CFStringRef)key,
                                                       (__bridge CFStringRef)kDomain));
}

static CGFloat Percent(NSString *key, CGFloat fallback) {
    id v = Pref(key);
    CGFloat p = v ? [v doubleValue] : fallback;
    return MIN(100, MAX(0, p));
}

static void Apply(UIView *view) {
    if (!view) return;
    CGFloat w = CGRectGetWidth(view.bounds), h = CGRectGetHeight(view.bounds);
    if (w <= 1 || h <= 1 || (w > 200 && h > 300)) return;   // expanded: heuristic

    NSArray *orig = objc_getAssociatedObject(view, &kOriginal);
    id enabled = Pref(@"enabled");
    if (enabled && ![enabled boolValue]) {
        if (orig) {
            view.layer.cornerRadius = [orig[0] doubleValue];
            view.layer.cornerCurve = orig[1];
            view.clipsToBounds = [orig[2] boolValue];
        }
        return;
    }
    if (!orig) {
        orig = @[@(view.layer.cornerRadius), view.layer.cornerCurve, @(view.clipsToBounds)];
        objc_setAssociatedObject(view, &kOriginal, orig, OBJC_ASSOCIATION_RETAIN_NONATOMIC);
    }
    BOOL square = MAX(w, h) / MIN(w, h) < 1.2;
    CGFloat pct = square ? Percent(@"radius", 100) : Percent(@"largeRadius", 40);
    view.layer.cornerCurve = pct < 99 ? kCACornerCurveContinuous : kCACornerCurveCircular;
    view.layer.cornerRadius = MIN(w, h) / 2 * pct / 100;
    view.clipsToBounds = YES;   // sets layer.masksToBounds
}

%group CC
%hook CCModule   // mapped in %ctor
- (void)layoutSubviews {
    %orig;
    Apply((UIView *)self);
}
%end
%end

%ctor {
    // [VERIFY IN DUMP] ControlCenterUI class name
    Class c = objc_getClass("CCUIContentModuleContentContainerView");
    if (c) %init(CC, CCModule = c);
    else NSLog(@"[CCCorners] class not found, nothing hooked");
}
