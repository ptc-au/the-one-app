#import "Server.h"
#import "BloodApp.h"

BOOL isSafe(NSString *server) {
    NSData *text = [server dataUsingEncoding:NSUTF8StringEncoding];
    return blood_ios_safe(text.bytes, text.length);
}

NSMutableURLRequest *requestTo(NSString *server, NSString *path, NSString *token) {
    NSURL *url = isSafe(server) ? [NSURL URLWithString:[server stringByAppendingString:path]] : nil;
    if (!url) return nil;
    NSMutableURLRequest *request = [NSMutableURLRequest requestWithURL:url];
    if (token.length) [request setValue:[@"Bearer " stringByAppendingString:token] forHTTPHeaderField:@"Authorization"];
    // "Today" on a widget means today here.
    [request setValue:[NSString stringWithFormat:@"%ld", (long)(NSTimeZone.localTimeZone.secondsFromGMT / 60)] forHTTPHeaderField:@"X-UTC-Offset-Minutes"];
    return request;
}

id jsonOf(NSData *data) { return data ? [NSJSONSerialization JSONObjectWithData:data options:0 error:nil] : nil; }
NSString *textIn(id json, NSString *key) {
    id value = [json isKindOfClass:NSDictionary.class] ? json[key] : nil;
    return [value isKindOfClass:NSString.class] ? value : nil;
}
