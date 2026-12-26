#import <UIKit/UIKit.h>

/// What `look.blood` says about the look of these screens, for the few parts that UIKit draws.

/// `T1`, `T2`, `RIM`, `SHEET` and `LINE` there are the greys 0xed, 0xa0, 0x29, 0x16 and 0x1c.
static inline UIColor *grey(int level) { return [UIColor colorWithWhite:level / 255.0 alpha:1]; }

/// How much larger than usual the phone's owner wants text. `ZOOM_MOST` there is the largest these screens have room for.
static inline double textScale(void) {
    NSNumber *scale = @{
        UIContentSizeCategoryExtraSmall: @0.85, UIContentSizeCategorySmall: @0.9, UIContentSizeCategoryMedium: @0.95,
        UIContentSizeCategoryExtraLarge: @1.1, UIContentSizeCategoryExtraExtraLarge: @1.2, UIContentSizeCategoryExtraExtraExtraLarge: @1.3,
        UIContentSizeCategoryAccessibilityMedium: @1.6, UIContentSizeCategoryAccessibilityLarge: @1.85, UIContentSizeCategoryAccessibilityExtraLarge: @2,
        UIContentSizeCategoryAccessibilityExtraExtraLarge: @2, UIContentSizeCategoryAccessibilityExtraExtraExtraLarge: @2,
    }[UIApplication.sharedApplication.preferredContentSizeCategory];
    return scale ? scale.doubleValue : 1;
}

/// How much the bar at the top of a page grows with the text, and how high it is; see `bar_h` there.
static inline double barScale(void) { return MIN(textScale(), 1.3); }
static inline CGFloat barHeight(void) { return 52 * MAX(barScale(), 1.0); }
