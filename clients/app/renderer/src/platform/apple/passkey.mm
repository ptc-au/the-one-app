// The system's passkey sheet (AuthenticationServices), for an iPhone's window and a Mac's: a page's WebAuthn options
// (JSON, its binary in base64url) in, the passkey used or made (WebAuthn's JSON) out, with its PRF output where the
// system has one (iOS 18, macOS 15). Both platforms compile this one file (`platform/apple.rs`).
#import <AuthenticationServices/AuthenticationServices.h>
#import <Foundation/Foundation.h>
#include <TargetConditionals.h>
#if TARGET_OS_OSX
#import <AppKit/AppKit.h>
#import <Security/SecTask.h>
#else
#import <UIKit/UIKit.h>
#endif

// What hears a passkey's answer: WebAuthn's JSON of the passkey used or made, or why there's none, and neither where its
// person cancelled.
typedef void (*ApplePasskey)(void* context, const char* error, const char* credential);

static NSData* unbase64url(id text) {
  if (![text isKindOfClass:[NSString class]]) return nil;
  NSMutableString* plain = [[[text stringByReplacingOccurrencesOfString:@"-" withString:@"+"] stringByReplacingOccurrencesOfString:@"_" withString:@"/"] mutableCopy];
  while (plain.length % 4) [plain appendString:@"="];
  return [[NSData alloc] initWithBase64EncodedString:plain options:0];
}

static NSString* base64url(NSData* data) {
  if (!data) return nil;
  NSString* text = [data base64EncodedStringWithOptions:0];
  text = [[text stringByReplacingOccurrencesOfString:@"+" withString:@"-"] stringByReplacingOccurrencesOfString:@"/" withString:@"_"];
  return [text stringByReplacingOccurrencesOfString:@"=" withString:@""];
}

// The PRF input WebAuthn's JSON asks for (`extensions.prf.eval.first`), if it asks for one.
static NSData* prfInput(NSDictionary* request) {
  id prf = [request[@"extensions"] isKindOfClass:[NSDictionary class]] ? request[@"extensions"][@"prf"] : nil;
  id eval = [prf isKindOfClass:[NSDictionary class]] ? prf[@"eval"] : nil;
  return [eval isKindOfClass:[NSDictionary class]] ? unbase64url(eval[@"first"]) : nil;
}

// One ask of AuthenticationServices' passkey sheet, which keeps itself until it's answered.
@interface OnePasskey : NSObject <ASAuthorizationControllerDelegate, ASAuthorizationControllerPresentationContextProviding>
@property(nonatomic, strong) ASPresentationAnchor window;
@property(nonatomic, copy) void (^answer)(NSString* error, NSDictionary* credential);
@property(nonatomic, strong) ASAuthorizationController* controller;
@property(nonatomic, strong) OnePasskey* kept;
@end

@implementation OnePasskey
// Asks for a passkey of WebAuthn's options `request` (as JSON, its binary in base64url) to be used, or with `create`
// made, over `window`, and tells `answer`. → whether it asked.
+ (BOOL)ask:(NSDictionary*)request create:(BOOL)create window:(ASPresentationAnchor)window answer:(void (^)(NSString*, NSDictionary*))answer {
  if (!window || ![request isKindOfClass:[NSDictionary class]]) return NO;
  NSData* challenge = unbase64url(request[@"challenge"]);
  if (!challenge) return NO;
  ASAuthorizationRequest* ask;
  if (create) {
    NSDictionary* rp = request[@"rp"];
    NSDictionary* user = request[@"user"];
    if (![rp isKindOfClass:[NSDictionary class]] || ![user isKindOfClass:[NSDictionary class]]) return NO;
    ASAuthorizationPlatformPublicKeyCredentialProvider* provider = [[ASAuthorizationPlatformPublicKeyCredentialProvider alloc] initWithRelyingPartyIdentifier:rp[@"id"]];
    ASAuthorizationPlatformPublicKeyCredentialRegistrationRequest* made = [provider createCredentialRegistrationRequestWithChallenge:challenge name:user[@"name"] userID:unbase64url(user[@"id"])];
    id selection = request[@"authenticatorSelection"];
    if ([selection isKindOfClass:[NSDictionary class]] && [selection[@"userVerification"] isKindOfClass:[NSString class]]) made.userVerificationPreference = selection[@"userVerification"];
    if (@available(iOS 18.0, macOS 15.0, *)) {
      NSData* input = prfInput(request);
      made.prf = input ? [[ASAuthorizationPublicKeyCredentialPRFRegistrationInput alloc] initWithInputValues:[[ASAuthorizationPublicKeyCredentialPRFAssertionInputValues alloc] initWithSaltInput1:input saltInput2:nil]]
                       : [ASAuthorizationPublicKeyCredentialPRFRegistrationInput checkForSupport];
    }
    ask = made;
  } else {
    ASAuthorizationPlatformPublicKeyCredentialProvider* provider = [[ASAuthorizationPlatformPublicKeyCredentialProvider alloc] initWithRelyingPartyIdentifier:request[@"rpId"]];
    ASAuthorizationPlatformPublicKeyCredentialAssertionRequest* used = [provider createCredentialAssertionRequestWithChallenge:challenge];
    NSMutableArray* allowed = [NSMutableArray array];
    for (id credential in [request[@"allowCredentials"] isKindOfClass:[NSArray class]] ? request[@"allowCredentials"] : @[]) {
      NSData* identifier = [credential isKindOfClass:[NSDictionary class]] ? unbase64url(credential[@"id"]) : nil;
      if (identifier) [allowed addObject:[[ASAuthorizationPlatformPublicKeyCredentialDescriptor alloc] initWithCredentialID:identifier]];
    }
    used.allowedCredentials = allowed;
    if ([request[@"userVerification"] isKindOfClass:[NSString class]]) used.userVerificationPreference = request[@"userVerification"];
    if (@available(iOS 18.0, macOS 15.0, *)) {
      NSData* input = prfInput(request);
      if (input) used.prf = [[ASAuthorizationPublicKeyCredentialPRFAssertionInput alloc] initWithInputValues:[[ASAuthorizationPublicKeyCredentialPRFAssertionInputValues alloc] initWithSaltInput1:input saltInput2:nil] perCredentialInputValues:nil];
    }
    ask = used;
  }
  OnePasskey* passkey = [[OnePasskey alloc] init];
  passkey.window = window;
  passkey.answer = answer;
  passkey.kept = passkey;
  passkey.controller = [[ASAuthorizationController alloc] initWithAuthorizationRequests:@[ ask ]];
  passkey.controller.delegate = passkey;
  passkey.controller.presentationContextProvider = passkey;
  [passkey.controller performRequests];
  return YES;
}

- (ASPresentationAnchor)presentationAnchorForAuthorizationController:(ASAuthorizationController*)controller {
  return self.window;
}

- (void)finish:(NSString*)error credential:(NSDictionary*)credential {
  if (self.answer) self.answer(error, credential);
  self.answer = nil;
  self.kept = nil;
}

- (void)authorizationController:(ASAuthorizationController*)controller didCompleteWithAuthorization:(ASAuthorization*)authorization {
  id given = authorization.credential;
  NSMutableDictionary* extensions = [NSMutableDictionary dictionary];
  if ([given isKindOfClass:[ASAuthorizationPlatformPublicKeyCredentialAssertion class]]) {
    ASAuthorizationPlatformPublicKeyCredentialAssertion* used = given;
    if (@available(iOS 18.0, macOS 15.0, *)) {
      if (used.prf) extensions[@"prf"] = @{@"results" : @{@"first" : base64url(used.prf.first)}};
    }
    NSString* identifier = base64url(used.credentialID);
    NSMutableDictionary* response = [@{@"clientDataJSON" : base64url(used.rawClientDataJSON), @"authenticatorData" : base64url(used.rawAuthenticatorData), @"signature" : base64url(used.signature)} mutableCopy];
    if (used.userID.length) response[@"userHandle"] = base64url(used.userID);
    return [self finish:nil credential:@{@"id" : identifier, @"rawId" : identifier, @"type" : @"public-key", @"authenticatorAttachment" : @"platform", @"response" : response, @"clientExtensionResults" : extensions}];
  }
  if ([given isKindOfClass:[ASAuthorizationPlatformPublicKeyCredentialRegistration class]]) {
    ASAuthorizationPlatformPublicKeyCredentialRegistration* made = given;
    if (@available(iOS 18.0, macOS 15.0, *)) {
      if (made.prf) {
        NSMutableDictionary* prf = [@{@"enabled" : @(made.prf.isSupported)} mutableCopy];
        if (made.prf.first) prf[@"results"] = @{@"first" : base64url(made.prf.first)};
        extensions[@"prf"] = prf;
      }
    }
    NSString* identifier = base64url(made.credentialID);
    NSDictionary* response = @{@"clientDataJSON" : base64url(made.rawClientDataJSON), @"attestationObject" : base64url(made.rawAttestationObject), @"transports" : @[ @"internal", @"hybrid" ]};
    return [self finish:nil credential:@{@"id" : identifier, @"rawId" : identifier, @"type" : @"public-key", @"authenticatorAttachment" : @"platform", @"response" : response, @"clientExtensionResults" : extensions}];
  }
  [self finish:@"That wasn't a passkey" credential:nil];
}

- (void)authorizationController:(ASAuthorizationController*)controller didCompleteWithError:(NSError*)error {
  if ([error.domain isEqualToString:ASAuthorizationErrorDomain] && error.code == ASAuthorizationErrorCanceled) return [self finish:nil credential:nil];
  [self finish:error.localizedDescription ?: @"The passkey didn't work" credential:nil];
}
@end

static const char* json(NSDictionary* credential) {
  return credential ? [[NSString alloc] initWithData:[NSJSONSerialization dataWithJSONObject:credential options:0 error:nil] encoding:NSUTF8StringEncoding].UTF8String : NULL;
}

// The window the sheet is over: an iPhone's `view`'s, a Mac's key window.
static ASPresentationAnchor anchor(void* view) {
#if TARGET_OS_OSX
  NSWindow* window = NSApp.keyWindow ?: NSApp.mainWindow;
  if (window) return window;
  for (NSWindow* each in NSApp.windows) {
    if (each.visible) return each;
  }
  return nil;
#else
  return ((__bridge UIView*)view).window;
#endif
}

// Whether this system has a passkey sheet for the app to use for what it needs: an iPhone always has. A Mac's needs
// PRF (macOS 15, where Unlock with Passkey gets its key from), and the app to be signed with Associated Domains
// (`com.apple.developer.associated-domains`, which a Developer ID app holds through its provisioning profile), which a
// build that wasn't, run from a terminal, isn't.
extern "C" bool apple_passkeys(void) {
#if TARGET_OS_OSX
  if (@available(macOS 15.0, *)) {
    SecTaskRef task = SecTaskCreateFromSelf(NULL);
    if (!task) return false;
    CFTypeRef domains = SecTaskCopyValueForEntitlement(task, CFSTR("com.apple.developer.associated-domains"), NULL);
    CFRelease(task);
    if (!domains) return false;
    CFRelease(domains);
    return true;
  }
  return false;
#else
  return true;
#endif
}

// The passkey sheet over `view`'s window (an iPhone's; a Mac's is over its key window), for WebAuthn's options `request`
// (JSON), to use a passkey or with `create` make one: its answer goes to `done`, once, from the main thread. → whether
// it asked.
extern "C" bool apple_passkey(void* view, const char* request, bool create, void* context, ApplePasskey done) {
  NSDictionary* asked = [NSJSONSerialization JSONObjectWithData:[NSData dataWithBytes:request length:strlen(request)] options:0 error:nil];
  void (^ask)(void) = ^{
    ASPresentationAnchor window = anchor(view);
    if (!window) return done(context, "There's no window to show the passkey sheet over", NULL);
    BOOL shown = [OnePasskey ask:asked create:create window:window answer:^(NSString* error, NSDictionary* credential) {
      done(context, error.UTF8String, json(credential));
    }];
    if (!shown) done(context, "That isn't a passkey request", NULL);
  };
  if (![asked isKindOfClass:[NSDictionary class]]) return false;
  // AppKit and UIKit show it from the main thread, which a page's request may not be on.
  if ([NSThread isMainThread]) ask(); else dispatch_async(dispatch_get_main_queue(), ask);
  return true;
}
