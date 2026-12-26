#import "Words.h"
#import "Look.h"
#import "Server.h"

/// How far a quote and each level of a list stand in.
static const CGFloat kIndent = 18;

/// What is copied is the text alone. With its looks it would be light grey on someone's white page.
@interface WordsView : UITextView
@end

@implementation WordsView
- (void)copy:(id)sender {
    (void)sender;
    NSString *picked = [self.text substringWithRange:self.selectedRange];
    if (picked.length) UIPasteboard.generalPasteboard.string = picked;
}
@end

static NSArray *listIn(id json, NSString *key) {
    id value = [json isKindOfClass:NSDictionary.class] ? json[key] : nil;
    return [value isKindOfClass:NSArray.class] ? value : @[];
}

static double numberIn(NSDictionary *json, NSString *key) { return [json[key] isKindOfClass:NSNumber.class] ? [json[key] doubleValue] : 0; }

static UIFont *fontOf(NSDictionary *run, CGFloat size, BOOL heavy) {
    BOOL bold = heavy || numberIn(run, @"b");
    UIFontWeight weight = bold ? UIFontWeightSemibold : UIAccessibilityIsBoldTextEnabled() ? UIFontWeightMedium : UIFontWeightRegular;
    UIFont *font = numberIn(run, @"c") ? [UIFont monospacedSystemFontOfSize:size * 0.88 weight:weight] : [UIFont systemFontOfSize:size weight:weight];
    if (!numberIn(run, @"i")) return font;
    UIFontDescriptor *slanted = [font.fontDescriptor fontDescriptorWithSymbolicTraits:font.fontDescriptor.symbolicTraits | UIFontDescriptorTraitItalic];
    return slanted ? [UIFont fontWithDescriptor:slanted size:0] : font;
}

/// The words of one line, without what puts it in its place.
static NSMutableAttributedString *wordsOf(NSDictionary *line, BOOL heavy) {
    static const CGFloat sizes[] = {16, 22, 19, 17, 16, 16, 16};
    NSUInteger level = MIN((NSUInteger)numberIn(line, @"level"), 6);
    BOOL block = numberIn(line, @"block"), quiet = numberIn(line, @"quiet") || numberIn(line, @"quotes");
    NSMutableAttributedString *words = [[NSMutableAttributedString alloc] init];
    for (NSDictionary *run in listIn(line, @"runs")) {
        NSString *text = textIn(run, @"t");
        if (!text.length) continue;
        NSMutableDictionary *look = [@{NSFontAttributeName: fontOf(run, sizes[level] * textScale(), heavy || level), NSForegroundColorAttributeName: grey(quiet ? 0xa0 : 0xed)} mutableCopy];
        if (numberIn(run, @"c") && !block) look[NSBackgroundColorAttributeName] = grey(0x29);
        if (numberIn(run, @"s")) look[NSStrikethroughStyleAttributeName] = @(NSUnderlineStyleSingle);
        NSURL *link = [NSURL URLWithString:textIn(run, @"u") ?: @""];
        if ([@[@"http", @"https"] containsObject:link.scheme.lowercaseString ?: @""]) look[NSLinkAttributeName] = link;
        [words appendAttributedString:[[NSAttributedString alloc] initWithString:text attributes:look]];
    }
    return words;
}

/// Where the columns of a table start, after its first.
static NSArray<NSTextTab *> *stopsOf(NSArray<NSAttributedString *> *rows) {
    NSMutableArray<NSNumber *> *wide = [NSMutableArray array];
    for (NSAttributedString *row in rows) {
        __block NSUInteger from = 0;
        [[row.string componentsSeparatedByString:@"\t"] enumerateObjectsUsingBlock:^(NSString *cell, NSUInteger i, BOOL *stop) {
            (void)stop;
            double w = ceil([row attributedSubstringFromRange:NSMakeRange(from, cell.length)].size.width);
            from += cell.length + 1;
            if (i < wide.count) wide[i] = @(MAX(wide[i].doubleValue, w)); else [wide addObject:@(w)];
        }];
    }
    NSMutableArray<NSTextTab *> *stops = [NSMutableArray array];
    double at = 0;
    for (NSUInteger i = 0; i + 1 < wide.count; i++) {
        at += wide[i].doubleValue + 20;
        [stops addObject:[[NSTextTab alloc] initWithTextAlignment:NSTextAlignmentNatural location:at options:@{}]];
    }
    return stops;
}

static NSAttributedString *textOf(NSDictionary *picked) {
    NSMutableAttributedString *all = [[NSMutableAttributedString alloc] init];
    NSArray<NSDictionary *> *lines = listIn(picked, @"lines");
    NSArray<NSTextTab *> *stops = nil;
    for (NSUInteger i = 0; i < lines.count; i++) {
        NSDictionary *line = lines[i], *before = i ? lines[i - 1] : nil;
        BOOL row = numberIn(line, @"row"), first = row && !numberIn(before, @"row");
        NSMutableAttributedString *words = wordsOf(line, first);
        if (first) {
            NSMutableArray *rows = [NSMutableArray arrayWithObject:words];
            for (NSUInteger next = i + 1; next < lines.count && numberIn(lines[next], @"row"); next++) [rows addObject:wordsOf(lines[next], NO)];
            stops = stopsOf(rows);
        }
        double depth = numberIn(line, @"depth"), in = kIndent * numberIn(line, @"quotes");
        NSString *mark = textIn(line, @"mark");
        NSMutableParagraphStyle *place = [[NSMutableParagraphStyle alloc] init];
        place.lineSpacing = numberIn(line, @"block") ? 2 : 3;
        place.firstLineHeadIndent = place.headIndent = in + kIndent * depth;
        if (mark.length) {
            NSAttributedString *sign = [[NSAttributedString alloc] initWithString:[mark stringByAppendingString:@" "] attributes:@{NSFontAttributeName: fontOf(@{}, 16 * textScale(), NO), NSForegroundColorAttributeName: grey(0xa0)}];
            [words insertAttributedString:sign atIndex:0];
            place.firstLineHeadIndent = in + kIndent * MAX(depth - 1, 0);
            place.headIndent = place.firstLineHeadIndent + ceil(sign.size.width);
        }
        // What doesn't fit of a row goes on under it, in from where rows start.
        if (row) { place.tabStops = stops; place.headIndent = in + kIndent * 2; }
        BOOL near = (numberIn(line, @"tight") && numberIn(before, @"tight"));
        double gap = !i ? 0 : numberIn(line, @"level") ? 20 : near && !first ? (row ? 8 : 5) : 12;
        if (i) [all appendAttributedString:[[NSAttributedString alloc] initWithString:@"\n"]];
        NSUInteger from = all.length;
        [all appendAttributedString:words];
        [all addAttribute:NSParagraphStyleAttributeName value:place range:NSMakeRange(from, all.length - from)];
        // Only the first line of a block of code stands off from what is before it.
        NSMutableParagraphStyle *top = [place mutableCopy];
        top.paragraphSpacingBefore = gap;
        if (all.length > from) [all addAttribute:NSParagraphStyleAttributeName value:top range:NSIntersectionRange([all.string paragraphRangeForRange:NSMakeRange(from, 0)], NSMakeRange(from, all.length - from))];
    }
    return all;
}

@implementation WordsController {
    NSDictionary *_picked;
    WordsView *_words;
}
- (instancetype)initWithPicked:(NSDictionary *)picked {
    if ((self = [super initWithNibName:nil bundle:nil])) _picked = [picked copy];
    return self;
}
- (void)loadView {
    _words = [[WordsView alloc] init];
    _words.editable = NO;
    _words.alwaysBounceVertical = YES;
    _words.backgroundColor = grey(0x16);
    // The same blue as a link in the conversation.
    _words.linkTextAttributes = @{NSForegroundColorAttributeName: [UIColor colorWithRed:0x82 / 255.0 green:0xb4 / 255.0 blue:0xe6 / 255.0 alpha:1]};
    _words.textContainerInset = UIEdgeInsetsMake(8, 16, 32, 16);
    _words.textContainer.lineFragmentPadding = 0;
    self.view = _words;
}
- (void)write { _words.attributedText = textOf(_picked); }
- (void)viewDidLoad {
    [super viewDidLoad];
    self.title = @"Select text";
    [self write];
    [self registerForTraitChanges:@[UITraitPreferredContentSizeCategory.class] withAction:@selector(write)];
    UINavigationBarAppearance *look = [[UINavigationBarAppearance alloc] init];
    [look configureWithOpaqueBackground];
    look.backgroundColor = grey(0x16);
    look.shadowColor = UIColor.clearColor;
    look.titleTextAttributes = @{NSForegroundColorAttributeName: grey(0xed), NSFontAttributeName: [UIFont systemFontOfSize:16 weight:UIFontWeightSemibold]};
    self.navigationItem.standardAppearance = self.navigationItem.scrollEdgeAppearance = look;
    __weak WordsController *weak = self;
    UIAction *close = [UIAction actionWithHandler:^(UIAction *action) { (void)action; [weak dismissViewControllerAnimated:YES completion:nil]; }];
    self.navigationItem.rightBarButtonItem = [[UIBarButtonItem alloc] initWithBarButtonSystemItem:UIBarButtonSystemItemDone primaryAction:close];
    self.navigationItem.rightBarButtonItem.tintColor = grey(0xed);
}
@end
