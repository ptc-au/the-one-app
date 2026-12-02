// Where each word of a picture is, by Vision's text recognition (`VNRecognizeTextRequest`, accurate): an iPhone's and a
// Mac's own reader of text, on the device. Both platforms compile this one file (`platform/apple.rs`).
#import <Foundation/Foundation.h>
#import <ImageIO/ImageIO.h>
#import <Vision/Vision.h>

typedef void (*AppleDetected)(void* context, const char* error, const char* texts);

// Reads the picture `bytes` (any format ImageIO reads) and tells `done`, from a queue of its own, a JSON array of
// `{rawValue, boundingBox: {x, y, width, height}}`, a word each in reading order, in the picture's own pixels as it's
// shown (its EXIF orientation applied, as `Picture` draws it), or why it couldn't.
extern "C" void apple_detect_text(const uint8_t* bytes, size_t length, void* context, AppleDetected done) {
  NSData* data = [NSData dataWithBytes:bytes length:length];
  dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
    @autoreleasepool {
      CGImageSourceRef source = CGImageSourceCreateWithData((__bridge CFDataRef)data, NULL);
      if (!source) return done(context, "That isn't a picture the device reads", NULL);
      NSDictionary* properties = CFBridgingRelease(CGImageSourceCopyPropertiesAtIndex(source, 0, NULL));
      double longest = MAX([properties[(NSString*)kCGImagePropertyPixelWidth] doubleValue], [properties[(NSString*)kCGImagePropertyPixelHeight] doubleValue]);
      // The thumbnail at the picture's own size is how ImageIO applies its orientation.
      CGImageRef image = CGImageSourceCreateThumbnailAtIndex(source, 0, (__bridge CFDictionaryRef)@{
        (NSString*)kCGImageSourceCreateThumbnailFromImageAlways: @YES,
        (NSString*)kCGImageSourceCreateThumbnailWithTransform: @YES,
        (NSString*)kCGImageSourceThumbnailMaxPixelSize: @(longest),
      });
      CFRelease(source);
      if (!image) return done(context, "That isn't a picture the device reads", NULL);
      double width = CGImageGetWidth(image), height = CGImageGetHeight(image);
      VNRecognizeTextRequest* request = [[VNRecognizeTextRequest alloc] init];
      request.recognitionLevel = VNRequestTextRecognitionLevelAccurate;
      NSError* error = nil;
      BOOL read = [[[VNImageRequestHandler alloc] initWithCGImage:image options:@{}] performRequests:@[ request ] error:&error];
      CGImageRelease(image);
      if (!read) return done(context, (error.localizedDescription ?: @"The text reader failed").UTF8String, NULL);
      NSMutableArray* texts = [NSMutableArray array];
      NSCharacterSet* spaces = NSCharacterSet.whitespaceAndNewlineCharacterSet;
      for (VNRecognizedTextObservation* line in request.results) {
        VNRecognizedText* text = [line topCandidates:1].firstObject;
        NSString* string = text.string;
        // A word is what's between spaces, as the web's `TextDetector` readers split a line, so "$47.85" is one.
        NSUInteger at = 0;
        while (at < string.length) {
          if ([spaces characterIsMember:[string characterAtIndex:at]]) { at++; continue; }
          NSUInteger end = at;
          while (end < string.length && ![spaces characterIsMember:[string characterAtIndex:end]]) end++;
          NSRange range = NSMakeRange(at, end - at);
          at = end;
          VNRectangleObservation* box = [text boundingBoxForRange:range error:nil];
          if (!box) continue;
          // Vision's boxes are 0 to 1 of the picture, from its bottom left.
          CGRect b = box.boundingBox;
          [texts addObject:@{
            @"rawValue": [string substringWithRange:range],
            @"boundingBox": @{@"x": @(b.origin.x * width), @"y": @((1 - b.origin.y - b.size.height) * height), @"width": @(b.size.width * width), @"height": @(b.size.height * height)},
          }];
        }
      }
      NSData* json = [NSJSONSerialization dataWithJSONObject:texts options:0 error:nil];
      done(context, NULL, [[NSString alloc] initWithData:json encoding:NSUTF8StringEncoding].UTF8String);
    }
  });
}
