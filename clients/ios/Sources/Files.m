#import "Files.h"
#import <AVFoundation/AVFoundation.h>
#import <ImageIO/ImageIO.h>
#import <PhotosUI/PhotosUI.h>
#import <UniformTypeIdentifiers/UniformTypeIdentifiers.h>
#if !TARGET_OS_MACCATALYST
#import <VisionKit/VisionKit.h>
#endif

/// The longest side of a photo that is sent, in pixels. Small print on a receipt can still be read then.
static const CGFloat kPhotoSide = 3000;
/// The most bytes in a photo that is sent. Some apps take less than `kFileMost`: Claims stops at 10 MB.
static const NSUInteger kPhotoMost = 4 * 1024 * 1024;
/// The most bytes in a file; see `MAX_BLOB` in Core. This way a video isn't read into memory first.
static const NSUInteger kFileMost = 15 * 1024 * 1024;
static NSString *const kTooLarge = @"a file can be at most 15 MB", *const kUnreadable = @"this file can't be read", *const kNoPhoto = @"this photo can't be read";

/// The first picture in `source`, upright and at most `side` pixels long. The caller releases it.
static CGImageRef CF_RETURNS_RETAINED uprightImage(CGImageSourceRef source, CGFloat side) {
    if (!source) return NULL;
    NSDictionary *how = @{
        (__bridge NSString *)kCGImageSourceCreateThumbnailFromImageAlways: @YES,
        (__bridge NSString *)kCGImageSourceCreateThumbnailWithTransform: @YES,
        (__bridge NSString *)kCGImageSourceThumbnailMaxPixelSize: @(side),
    };
    return CGImageSourceCreateThumbnailAtIndex(source, 0, (__bridge CFDictionaryRef)how);
}

/// `photo` as an upright JPEG of at most `side` pixels and about `most` bytes, on white where it is see-through. Where it was taken is left out.
static NSData *jpegOf(UIImage *photo, CGFloat side, NSUInteger most) {
    CGFloat wide = photo.size.width * photo.scale, high = photo.size.height * photo.scale;
    if (wide < 1 || high < 1) return nil;
    CGFloat fit = MIN(1, side / MAX(wide, high));
    CGRect box = CGRectMake(0, 0, MAX(1, round(wide * fit)), MAX(1, round(high * fit)));
    UIGraphicsImageRendererFormat *format = [UIGraphicsImageRendererFormat preferredFormat];
    format.scale = 1;
    format.opaque = YES;
    format.preferredRange = UIGraphicsImageRendererFormatRangeStandard;
    UIImage *upright = [[[UIGraphicsImageRenderer alloc] initWithSize:box.size format:format] imageWithActions:^(UIGraphicsImageRendererContext *context) {
        [UIColor.whiteColor setFill];
        [context fillRect:box];
        [photo drawInRect:box];
    }];
    NSData *jpeg = nil;
    for (NSNumber *quality in @[@0.8, @0.6, @0.4, @0.2]) {
        jpeg = UIImageJPEGRepresentation(upright, quality.doubleValue);
        if (jpeg.length <= most) break;
    }
    return jpeg;
}

/// The same for a picture in a file. Releases `source`.
static NSData *photoFrom(CGImageSourceRef CF_RELEASES_ARGUMENT source) {
    CGImageRef image = uprightImage(source, kPhotoSide);
    if (source) CFRelease(source);
    if (!image) return nil;
    NSData *jpeg = jpegOf([UIImage imageWithCGImage:image], kPhotoSide, kPhotoMost);
    CGImageRelease(image);
    return jpeg;
}

/// `name` for a photo that is a JPEG now: "IMG_1.HEIC" is "IMG_1.jpg". A dot that starts no kind of picture is part of the name.
static NSString *jpegName(NSString *name) {
    UTType *type = name.pathExtension.length ? [UTType typeWithFilenameExtension:name.pathExtension] : nil;
    return [[type conformsToType:UTTypeImage] ? name.stringByDeletingPathExtension : name stringByAppendingPathExtension:@"jpg"];
}

/// What a photo or a scan is called that was taken at `when`, such as "Receipt-20261224-093015.jpg".
static NSString *cameraName(NSDate *when, NSString *extension) {
    NSDateFormatter *format = [[NSDateFormatter alloc] init];
    format.locale = [NSLocale localeWithLocaleIdentifier:@"en_US_POSIX"];
    format.calendar = [NSCalendar calendarWithIdentifier:NSCalendarIdentifierGregorian];
    format.dateFormat = @"yyyyMMdd-HHmmss";
    return [NSString stringWithFormat:@"Receipt-%@.%@", [format stringFromDate:when], extension];
}

NSData *pixelsOf(NSData *data, CGSize room, CGSize *size) {
    CGImageSourceRef source = data ? CGImageSourceCreateWithData((__bridge CFDataRef)data, NULL) : NULL;
    if (!source) return nil;
    NSString *name = (__bridge NSString *)CGImageSourceGetType(source);
    UTType *type = name ? [UTType typeWithIdentifier:name] : nil;
    // iOS can also draw the first page of a PDF, but that one should open as a document.
    CGImageRef image = [type conformsToType:UTTypePDF] ? NULL : uprightImage(source, MAX(room.width, room.height));
    CFRelease(source);
    if (!image) return nil;
    CGFloat wide = CGImageGetWidth(image), high = CGImageGetHeight(image), fit = MIN(1, MIN(room.width / wide, room.height / high));
    size_t w = MAX(1, (size_t)round(wide * fit)), h = MAX(1, (size_t)round(high * fit));
    NSMutableData *pixels = [NSMutableData dataWithLength:w * h * 4];
    CGColorSpaceRef space = CGColorSpaceCreateWithName(kCGColorSpaceSRGB);
    CGContextRef context = CGBitmapContextCreate(pixels.mutableBytes, w, h, 8, w * 4, space, (CGBitmapInfo)kCGImageAlphaPremultipliedLast | kCGBitmapByteOrder32Big);
    CGColorSpaceRelease(space);
    if (context) {
        // What is black on nothing, such as a scan or a logo, has to be read on a dark page.
        CGContextSetRGBFillColor(context, 1, 1, 1, 1);
        CGContextFillRect(context, CGRectMake(0, 0, w, h));
        CGContextSetInterpolationQuality(context, kCGInterpolationHigh);
        CGContextDrawImage(context, CGRectMake(0, 0, w, h), image);
        CGContextRelease(context);
    }
    CGImageRelease(image);
    if (!context) return nil;
    *size = CGSizeMake(w, h);
    return pixels;
}

/// What `accept` allows. Anything, when it says nothing that iOS knows.
static NSArray<UTType *> *typesIn(NSString *accept) {
    NSDictionary<NSString *, UTType *> *families = @{@"image/*": UTTypeImage, @"video/*": UTTypeMovie, @"audio/*": UTTypeAudio, @"text/*": UTTypeText, @"*/*": UTTypeItem};
    NSMutableArray<UTType *> *types = [NSMutableArray array];
    for (NSString *part in [accept.lowercaseString componentsSeparatedByString:@","]) {
        NSString *word = [part stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
        if (!word.length) continue;
        UTType *type = families[word] ?: [word hasPrefix:@"."] ? [UTType typeWithFilenameExtension:[word substringFromIndex:1]] : [UTType typeWithMIMEType:word];
        if (type) [types addObject:type];
    }
    return types.count ? types : @[UTTypeItem];
}

/// Stands for a file that couldn't be made, so that the app says why.
static FileReader noFile(NSString *name, NSString *why) {
    return ^(void (^done)(NSString *, NSString *, NSData *, NSString *)) { done(name, nil, nil, why); };
}

@interface FilePicker () <PHPickerViewControllerDelegate, UIImagePickerControllerDelegate, UINavigationControllerDelegate, UIDocumentPickerDelegate>
@end

#if !TARGET_OS_MACCATALYST
@interface FilePicker () <VNDocumentCameraViewControllerDelegate>
@end

/// The longest side of a page in a scanned PDF, in pixels, and the most bytes in all of its pages together.
static const CGFloat kPageSide = 2400;
static const NSUInteger kPagesMost = 8 * 1024 * 1024;

/// The pages of `scan` as one PDF. `why` says what went wrong when there is none.
static NSData *pdfOf(VNDocumentCameraScan *scan, NSString **why) {
    NSUInteger count = scan.pageCount;
    __block BOOL whole = YES;
    // As wide as A4, in points. Each page has the shape of its picture.
    CGFloat wide = 595;
    UIGraphicsPDFRenderer *renderer = [[UIGraphicsPDFRenderer alloc] initWithBounds:CGRectMake(0, 0, wide, 842)];
    NSData *pdf = [renderer PDFDataWithActions:^(UIGraphicsPDFRendererContext *context) {
        for (NSUInteger i = 0; i < count && whole; i++) {
            @autoreleasepool {
                NSData *jpeg = jpegOf([scan imageOfPageAtIndex:i], kPageSide, kPagesMost / count);
                UIImage *page = jpeg ? [UIImage imageWithData:jpeg] : nil;
                if (!page) { whole = NO; break; }
                CGRect box = CGRectMake(0, 0, wide, round(wide * page.size.height / page.size.width));
                [context beginPageWithBounds:box pageInfo:@{}];
                [page drawInRect:box];
            }
        }
    }];
    if (!whole || !pdf.length) { *why = @"this scan can't be read"; return nil; }
    if (pdf.length > kFileMost) { *why = kTooLarge; return nil; }
    return pdf;
}
#endif

@implementation FilePicker {
    NSArray<UTType *> *_types;
    BOOL _multiple;
    void (^_then)(NSArray<FileReader> *);
}

- (instancetype)initWithAccept:(NSString *)accept multiple:(BOOL)multiple then:(void (^)(NSArray<FileReader> *))then {
    if (!(self = [super init])) return nil;
    _types = typesIn(accept);
    _multiple = multiple;
    _then = [then copy];
    return self;
}

- (void)openOver:(UIViewController *)page {
    BOOL photos = NO, scans = NO;
    for (UTType *type in _types) if ([type conformsToType:UTTypeImage] || [type isEqual:UTTypeItem]) photos = YES;
#if !TARGET_OS_MACCATALYST
    scans = VNDocumentCameraViewController.isSupported && (photos || [self takes:UTTypePDF]);
#endif
    if (!photos && !scans) { [self openFilesOver:page]; return; }
    UIAlertController *ways = [UIAlertController alertControllerWithTitle:nil message:nil preferredStyle:UIAlertControllerStyleActionSheet];
    __weak UIViewController *weak = page;
#if !TARGET_OS_MACCATALYST
    if (scans) [ways addAction:[UIAlertAction actionWithTitle:@"Scan Document" style:UIAlertActionStyleDefault handler:^(UIAlertAction *action) { (void)action; [self openScannerOver:weak]; }]];
#endif
    if (photos) [ways addAction:[UIAlertAction actionWithTitle:@"Choose Photos" style:UIAlertActionStyleDefault handler:^(UIAlertAction *action) { (void)action; [self openPhotosOver:weak]; }]];
    if (photos && [UIImagePickerController isSourceTypeAvailable:UIImagePickerControllerSourceTypeCamera])
        [ways addAction:[UIAlertAction actionWithTitle:@"Take Photo" style:UIAlertActionStyleDefault handler:^(UIAlertAction *action) { (void)action; [self openCameraOver:weak]; }]];
    [ways addAction:[UIAlertAction actionWithTitle:@"Attach Files" style:UIAlertActionStyleDefault handler:^(UIAlertAction *action) { (void)action; [self openFilesOver:weak]; }]];
    [ways addAction:[UIAlertAction actionWithTitle:@"Cancel" style:UIAlertActionStyleCancel handler:nil]];
    UIPopoverPresentationController *popover = ways.popoverPresentationController;
    if (popover) {
        popover.sourceView = page.view;
        popover.sourceRect = CGRectMake(CGRectGetMidX(page.view.bounds), CGRectGetMidY(page.view.bounds), 1, 1);
        popover.permittedArrowDirections = 0;
    }
    [page presentViewController:ways animated:YES completion:nil];
}

- (void)scanOver:(UIViewController *)page {
#if !TARGET_OS_MACCATALYST
    if (VNDocumentCameraViewController.isSupported) { [self openScannerOver:page]; return; }
#endif
    [self openOver:page];
}

#pragma mark Photos

- (void)openPhotosOver:(UIViewController *)page {
    PHPickerConfiguration *config = [[PHPickerConfiguration alloc] init];
    config.filter = PHPickerFilter.imagesFilter;
    config.selectionLimit = _multiple ? 0 : 1;
    // It becomes a JPEG here anyway, so iOS doesn't have to make one first.
    config.preferredAssetRepresentationMode = PHPickerConfigurationAssetRepresentationModeCurrent;
    PHPickerViewController *photos = [[PHPickerViewController alloc] initWithConfiguration:config];
    photos.delegate = self;
    [page presentViewController:photos animated:YES completion:nil];
}

- (void)picker:(PHPickerViewController *)picker didFinishPicking:(NSArray<PHPickerResult *> *)results {
    [picker dismissViewControllerAnimated:YES completion:nil];
    NSMutableArray<FileReader> *files = [NSMutableArray array];
    for (PHPickerResult *result in results) {
        NSItemProvider *photo = result.itemProvider;
        FileReader read = ^(void (^done)(NSString *, NSString *, NSData *, NSString *)) {
            NSString *name = jpegName(photo.suggestedName ?: @"Photo");
            // The file is gone once this block ends.
            [photo loadFileRepresentationForTypeIdentifier:UTTypeImage.identifier completionHandler:^(NSURL *url, NSError *error) {
                (void)error;
                NSData *jpeg = url ? photoFrom(CGImageSourceCreateWithURL((__bridge CFURLRef)url, NULL)) : nil;
                done(name, @"image/jpeg", jpeg, jpeg ? nil : kNoPhoto);
            }];
        };
        [files addObject:read];
    }
    [self give:files];
}

#pragma mark The camera

/// Whether the camera is off for this app, which then says so. It would only show black.
- (BOOL)isCameraOffOver:(UIViewController *)page {
    AVAuthorizationStatus may = [AVCaptureDevice authorizationStatusForMediaType:AVMediaTypeVideo];
    if (may != AVAuthorizationStatusDenied && may != AVAuthorizationStatusRestricted) return NO;
    UIAlertController *off = [UIAlertController alertControllerWithTitle:@"The camera is off for this app" message:@"You can turn it on in Settings." preferredStyle:UIAlertControllerStyleAlert];
    [off addAction:[UIAlertAction actionWithTitle:@"Cancel" style:UIAlertActionStyleCancel handler:nil]];
    [off addAction:[UIAlertAction actionWithTitle:@"Settings" style:UIAlertActionStyleDefault handler:^(UIAlertAction *action) {
        (void)action;
        [UIApplication.sharedApplication openURL:[NSURL URLWithString:UIApplicationOpenSettingsURLString] options:@{} completionHandler:nil];
    }]];
    [page presentViewController:off animated:YES completion:nil];
    return YES;
}

- (void)openCameraOver:(UIViewController *)page {
    if ([self isCameraOffOver:page]) return;
    UIImagePickerController *camera = [[UIImagePickerController alloc] init];
    camera.sourceType = UIImagePickerControllerSourceTypeCamera;
    camera.delegate = self;
    [page presentViewController:camera animated:YES completion:nil];
}

- (void)imagePickerController:(UIImagePickerController *)camera didFinishPickingMediaWithInfo:(NSDictionary<UIImagePickerControllerInfoKey, id> *)info {
    [camera dismissViewControllerAnimated:YES completion:nil];
    UIImage *photo = info[UIImagePickerControllerOriginalImage];
    NSString *name = cameraName(NSDate.date, @"jpg");
    if (!photo) { [self give:@[noFile(name, kNoPhoto)]]; return; }
    FileReader read = ^(void (^done)(NSString *, NSString *, NSData *, NSString *)) {
        dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
            NSData *jpeg = jpegOf(photo, kPhotoSide, kPhotoMost);
            done(name, @"image/jpeg", jpeg, jpeg ? nil : kNoPhoto);
        });
    };
    [self give:@[read]];
}

- (void)imagePickerControllerDidCancel:(UIImagePickerController *)camera { [camera dismissViewControllerAnimated:YES completion:nil]; }

#pragma mark Scans

#if !TARGET_OS_MACCATALYST
- (void)openScannerOver:(UIViewController *)page {
    if ([self isCameraOffOver:page]) return;
    VNDocumentCameraViewController *scanner = [[VNDocumentCameraViewController alloc] init];
    scanner.delegate = self;
    [page presentViewController:scanner animated:YES completion:nil];
}

/// One page is a JPEG and more of them are one PDF, as far as the app takes those.
- (void)documentCameraViewController:(VNDocumentCameraViewController *)scanner didFinishWithScan:(VNDocumentCameraScan *)scan {
    [scanner dismissViewControllerAnimated:YES completion:nil];
    NSUInteger count = scan.pageCount;
    if (!count) return;
    NSDate *now = NSDate.date;
    BOOL jpegs = [self takes:UTTypeJPEG], pdf = [self takes:UTTypePDF];
    if (pdf && (count > 1 || !jpegs)) {
        NSString *name = cameraName(now, @"pdf");
        FileReader read = ^(void (^done)(NSString *, NSString *, NSData *, NSString *)) {
            dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
                NSString *why = nil;
                NSData *data = pdfOf(scan, &why);
                done(name, @"application/pdf", data, why);
            });
        };
        [self give:@[read]];
        return;
    }
    if (count > 1 && !_multiple) { [self give:@[noFile(cameraName(now, @"jpg"), @"only one page can be added here")]]; return; }
    NSMutableArray<FileReader> *files = [NSMutableArray array];
    for (NSUInteger i = 0; i < count; i++) {
        // The pages of one scan come at the same second.
        NSString *name = cameraName(now, count > 1 ? [NSString stringWithFormat:@"%lu.jpg", (unsigned long)(i + 1)] : @"jpg");
        FileReader read = ^(void (^done)(NSString *, NSString *, NSData *, NSString *)) {
            dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
                NSData *jpeg = jpegOf([scan imageOfPageAtIndex:i], kPhotoSide, kPhotoMost);
                done(name, @"image/jpeg", jpeg, jpeg ? nil : @"this scan can't be read");
            });
        };
        [files addObject:read];
    }
    [self give:files];
}

- (void)documentCameraViewControllerDidCancel:(VNDocumentCameraViewController *)scanner { [scanner dismissViewControllerAnimated:YES completion:nil]; }

- (void)documentCameraViewController:(VNDocumentCameraViewController *)scanner didFailWithError:(NSError *)error {
    [scanner dismissViewControllerAnimated:YES completion:nil];
    [self give:@[noFile(@"Scan", error.localizedDescription ?: @"the scanner didn't work")]];
}
#endif

#pragma mark Files

- (void)openFilesOver:(UIViewController *)page {
    UIDocumentPickerViewController *files = [[UIDocumentPickerViewController alloc] initForOpeningContentTypes:_types asCopy:YES];
    files.allowsMultipleSelection = _multiple;
    files.delegate = self;
    [page presentViewController:files animated:YES completion:nil];
}

/// Whether whoever asked for the files takes one of this type.
- (BOOL)takes:(UTType *)type {
    for (UTType *allowed in _types) if ([type conformsToType:allowed]) return YES;
    return NO;
}

/// Whether a JPEG is as good as `type` for whoever asked for the files.
- (BOOL)takesJPEGFor:(UTType *)type {
    // One that moves would stand still, and a drawing has no pixels.
    if (![type conformsToType:UTTypeImage] || [type conformsToType:UTTypeGIF] || [type conformsToType:UTTypeSVG]) return NO;
    return [self takes:UTTypeJPEG];
}

- (void)documentPicker:(UIDocumentPickerViewController *)picker didPickDocumentsAtURLs:(NSArray<NSURL *> *)urls {
    (void)picker;
    NSMutableArray<FileReader> *files = [NSMutableArray array];
    for (NSURL *url in urls) {
        FileReader read = ^(void (^done)(NSString *, NSString *, NSData *, NSString *)) {
            dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
                NSString *name = url.lastPathComponent ?: @"File";
                UTType *type = [UTType typeWithFilenameExtension:url.pathExtension];
                NSNumber *size = nil;
                [url getResourceValue:&size forKey:NSURLFileSizeKey error:nil];
                // Only Apple's own devices show the first two, and hardly any app takes the third.
                BOOL own = [type conformsToType:UTTypeHEIC] || [type conformsToType:UTTypeHEIF];
                BOOL turns = own || ([self takesJPEGFor:type] && ([type conformsToType:UTTypeTIFF] || size.unsignedIntegerValue > kPhotoMost));
                NSData *jpeg = turns ? photoFrom(CGImageSourceCreateWithURL((__bridge CFURLRef)url, NULL)) : nil;
                if (jpeg || own) done(jpegName(name), @"image/jpeg", jpeg, jpeg ? nil : kUnreadable);
                else if (size.unsignedIntegerValue > kFileMost) done(name, nil, nil, kTooLarge);
                else {
                    NSData *data = [NSData dataWithContentsOfURL:url];
                    done(name, type.preferredMIMEType ?: @"application/octet-stream", data, data ? nil : kUnreadable);
                }
                // This is the copy that iOS made for this app.
                [NSFileManager.defaultManager removeItemAtURL:url error:nil];
            });
        };
        [files addObject:read];
    }
    [self give:files];
}

- (void)give:(NSArray<FileReader> *)files { if (files.count) _then(files); }
@end
